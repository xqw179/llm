"""通用 Python 出站出口（纯 Python 标准库，无第三方依赖）

用途：给网关里个别上游换一条出站路径。Node 的 fetch 与 Python 的 http.client
在 TLS 指纹、代理实现和流式读取行为上都不同；当某个上游的 Node 直连被拦、
或被本地代理掐断时，可以把该 provider 标成 `egress: "python"`，由网关把请求
交给这个 sidecar 代发，其余路由、健康度和用量统计完全不变。

安全模型：
  - 只监听回环地址；
  - 每个请求都必须带网关进程随机生成的 token（X-Local-LLM-Gateway-Egress-Token），
    否则 403。token 只在网关子进程环境里，不写日志、不落盘；
  - 上游地址由请求头 X-Local-LLM-Gateway-Egress-Upstream 指定，只接受
    http/https 的远程主机；回环/本机地址一律拒绝，避免被当成内网端口转发器。

用法（通常由网关自动拉起，不需要手工运行）：
    python python_egress.py [port]        默认端口 8788

支持流式响应（SSE）：当上游返回 200 且 text/event-stream 时逐块透传。
错误响应（4xx/5xx）整体读取后原样透传，不做流式处理。
"""
import http.client
import http.server
import hmac
import ipaddress
import os
import socketserver
import ssl
import sys
import urllib.parse

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8788
AUTH_ENV = "LOCAL_LLM_GATEWAY_EGRESS_TOKEN"
AUTH_HEADER = "X-Local-LLM-Gateway-Egress-Token"
TARGET_HEADER = "X-Local-LLM-Gateway-Egress-Upstream"
EGRESS_PROXY_ENV = "LOCAL_LLM_GATEWAY_EGRESS_PROXY"
AUTH_TOKEN = os.environ.get(AUTH_ENV, "")
PING_PATH = "/__python_egress_ping"
PING_BODY = b"python-egress-ok"

# 这两个头只在网关与 sidecar 之间有意义，绝不能转给上游。
STRIP = {"user-agent", "http-referer", "x-title", "x-zcode", "host",
         "content-length", "accept-encoding", "connection",
         AUTH_HEADER.lower(), TARGET_HEADER.lower()}

BROWSER_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
              "AppleWebKit/537.36 (KHTML, like Gecko) "
              "Chrome/126.0.0.0 Safari/537.36")


def _split_upstream(url):
    parsed = urllib.parse.urlsplit(url)
    scheme = parsed.scheme or "https"
    host = parsed.hostname or ""
    port = parsed.port or (443 if scheme == "https" else 80)
    path = parsed.path or "/"
    if parsed.query:
        path += "?" + parsed.query
    return scheme, host, port, path


def _is_loopback(host):
    host = (host or "").strip("[]").lower()
    if not host:
        return True
    if host in ("localhost", "localhost.localdomain"):
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


# 回环目标默认拒绝：出口只该把请求发往真实上游，不该变成内网端口转发器。
# 端到端测试要用本机假上游，只能靠这个显式开关放行；生产不要设置。
ALLOW_LOOPBACK = os.environ.get("LOCAL_LLM_GATEWAY_EGRESS_ALLOW_LOOPBACK") == "1"


def _target_from_headers(headers):
    """从请求头解析目标 origin。返回 (origin, error)。"""
    raw = (headers.get(TARGET_HEADER) or "").strip()
    if not raw:
        return None, "missing " + TARGET_HEADER
    try:
        parsed = urllib.parse.urlsplit(raw)
    except ValueError:
        return None, "invalid target"
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        return None, "target must be http(s) URL"
    if parsed.username or parsed.password:
        return None, "target must not contain credentials"
    if parsed.query or parsed.fragment or parsed.path not in ("", "/"):
        return None, "target must be an origin (scheme://host[:port])"
    if _is_loopback(parsed.hostname) and not ALLOW_LOOPBACK:
        return None, "loopback targets are not proxied"
    return raw.rstrip("/"), None


def _bypass_proxy(host):
    """NO_PROXY 匹配。用 http.client 改写后不再有 urllib 的 proxy_bypass，
    这条逻辑必须自己补：否则回环/直连白名单会被无视，sidecar 照样把本地
    上游推给代理，表现为"明明配了 NO_PROXY 还是 502"。
    """
    raw = os.environ.get("NO_PROXY") or os.environ.get("no_proxy") or ""
    host = (host or "").lower()
    if not host:
        return False
    for item in raw.split(","):
        entry = item.strip().lower()
        if not entry:
            continue
        if entry == "*":
            return True
        # 去掉可能带的端口，NO_PROXY 里写 host:port 也只按主机匹配
        entry = entry.rsplit(":", 1)[0] if entry.count(":") == 1 else entry
        if entry.startswith("."):
            if host == entry[1:] or host.endswith(entry):
                return True
        elif host == entry or host.endswith("." + entry):
            return True
    return False


def _upstream_proxy(host=None):
    """解析要用的本地代理地址，没有则返回空串。

    优先级：先看网关显式注入的 LOCAL_LLM_GATEWAY_EGRESS_PROXY（split 模式走
    这条），再回落 HTTP(S)_PROXY（proxy-all 模式启动脚本会把前者清空、只设
    后者）。少了这个回落，proxy-all 模式下会退化成直连。
    """
    for name in (EGRESS_PROXY_ENV, "HTTPS_PROXY", "https_proxy",
                 "HTTP_PROXY", "http_proxy"):
        value = os.environ.get(name, "").strip()
        if value:
            return "" if host and _bypass_proxy(host) else value
    return ""


def _open_upstream(method, origin, path, headers, body):
    """向上游发起请求，返回 (response, error)。

    用 http.client 而非 urllib.request：实测 urllib 经本地代理读 SSE 流时
    会在收到 1-2 个 chunk 后抛 IncompleteRead（上游其实还在发），http.client
    走同一条代理隧道则能完整读完。20 次对照：urllib 1 成 19 败，http.client
    20 成 0 败。

    连接/握手阶段的失败不向上抛：反代自己的异常只会给客户端一个没有 body 的
    500，网关侧无法区分"上游 5xx"和"连不上"，错误分类会退化成 network。
    这里返回 (None, err) 让调用方回一个带 JSON 的 502，至少可读、可归类。
    """
    scheme, host, port, _ = _split_upstream(origin)
    proxy = _upstream_proxy(host)
    default_port = 443 if scheme == "https" else 80
    authority = host if port == default_port else f"{host}:{port}"
    # Host 必须指向真正的上游：走代理时请求行是绝对 URI，http.client 默认会把
    # 代理主机名写进 Host；隧道模式下客户端传来的 Host 又是 sidecar 自己的地址。
    headers = dict(headers)
    headers["Host"] = authority
    last_err = None
    for attempt in range(2):
        target = path
        if proxy:
            parsed = urllib.parse.urlsplit(
                proxy if "://" in proxy else "http://" + proxy)
            if scheme == "https":
                conn = http.client.HTTPSConnection(
                    parsed.hostname, parsed.port or 80, timeout=300)
                conn.set_tunnel(host, port)
            else:
                # 明文上游经 HTTP 代理：用绝对 URI 直接请求代理，不能 set_tunnel
                # ——隧道里再套 TLS 会把 http 上游打成握手失败。
                conn = http.client.HTTPConnection(
                    parsed.hostname, parsed.port or 80, timeout=300)
                target = origin + path
        elif scheme == "https":
            conn = http.client.HTTPSConnection(host, port, timeout=300)
        else:
            conn = http.client.HTTPConnection(host, port, timeout=300)
        try:
            conn.putrequest(method, target, skip_host=True)
            for k, v in headers.items():
                conn.putheader(k, v)
            if body is not None:
                conn.putheader("Content-Length", str(len(body)))
            conn.endheaders(message_body=body)
            return conn.getresponse(), None
        except Exception as err:
            try:
                conn.close()
            except Exception:
                pass
            last_err = err
            # 只在"连接/握手阶段"失败时重试：这类异常抛自 putrequest 或 TLS
            # 握手，请求体还没完整送到上游，重建连接重发不会造成重复计费。
            # 一旦 endheaders 之后抛错（响应已开始回流），getresponse 会返回
            # 而不是抛，所以走不到这里；但为防 http.client 实现变化，
            # 保守地只对已知的连接类异常重试。
            if not isinstance(err, (OSError, http.client.HTTPException,
                                    ssl.SSLError)):
                break
    return None, last_err


class EgressHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _authenticated(self):
        supplied = self.headers.get(AUTH_HEADER, "")
        return bool(AUTH_TOKEN) and hmac.compare_digest(supplied, AUTH_TOKEN)

    def _json_error(self, status, message, errtype):
        payload = ('{"error": {"message": "%s", "type": "%s"}}'
                   % (message, errtype)).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(payload)

    def _proxy(self):
        if not self._authenticated():
            # 没有 token 的本地进程不能借用这条出口，否则它就是一个开放代理。
            self._json_error(403, "missing or invalid egress token",
                             "egress_unauthorized")
            return

        origin, target_err = _target_from_headers(self.headers)
        if origin is None:
            self._json_error(400, target_err, "egress_bad_target")
            return

        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None

        fwd_headers = {}
        for k, v in self.headers.items():
            if k.lower() in STRIP:
                continue
            fwd_headers[k] = v
        fwd_headers["User-Agent"] = BROWSER_UA
        fwd_headers["Accept"] = "application/json, text/event-stream"

        conn, open_err = _open_upstream(self.command, origin, self.path,
                                        fwd_headers, body)
        if conn is None:
            # 连不上游（代理挂了 / TLS 被重置）。给一个带 JSON body 的 502：
            # 网关的 classifyUpstream 会按 5xx 记为可重试的 upstream_5xx，
            # 比一个空 500 更可读，也不会被误判成 4xx 而拒绝故障转移。
            self._json_error(
                502,
                "egress upstream unreachable: %s" % type(open_err).__name__,
                "egress_upstream_unreachable")
            print(f"{self.command} {self.path} -> 502 (unreachable: "
                  f"{type(open_err).__name__})", flush=True)
            return

        status = conn.status
        ctype = conn.getheader("Content-Type") or ""
        # 只有 2xx 且确实是 SSE 才走流式；错误响应一律整体透传
        is_stream = (200 <= status < 300) and ("text/event-stream" in ctype)

        # 透传响应头（跳过 hop-by-hop / 会让 BaseHTTPRequestHandler 困惑的）
        skip = {"transfer-encoding", "connection", "content-length",
                "content-encoding"}
        out_headers = []
        for k, v in conn.getheaders():
            if k.lower() in skip:
                continue
            out_headers.append((k, v))

        if is_stream:
            self.send_response(status)
            for k, v in out_headers:
                self.send_header(k, v)
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            try:
                while True:
                    chunk = conn.read(4096)
                    if not chunk:
                        break
                    self.wfile.write(b"%x\r\n" % len(chunk) + chunk + b"\r\n")
                    self.wfile.flush()
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
            except (ConnectionError, BrokenPipeError, http.client.HTTPException):
                # 读流中途断开：客户端已经走了（BrokenPipe）或上游自己断了
                # （IncompleteRead）。header 已发出、无法改状态码，只能补一个
                # chunked 结束块让下游的 SSE 解析器干净收尾，否则客户端会卡在
                # "等 [DONE]" 上直到自己的超时。
                try:
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                except (ConnectionError, BrokenPipeError):
                    pass
        else:
            data = conn.read()
            self.send_response(status)
            for k, v in out_headers:
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)

        conn.close()

        print(f"{self.command} {self.path} -> {status}"
              f"{' (stream)' if is_stream else ''}", flush=True)

    do_POST = _proxy
    do_PUT = _proxy
    do_DELETE = _proxy
    do_PATCH = _proxy
    do_HEAD = _proxy
    do_OPTIONS = _proxy

    def _ping(self):
        # 只有由当前网关进程传入 token 的 sidecar 才能通过身份哨兵。
        # 固定响应体本身不构成认证，且 token 不写日志。
        if not self._authenticated():
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(PING_BODY)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(PING_BODY)

    def do_GET(self):
        if self.path.split("?", 1)[0] == PING_PATH:
            self._ping()
        else:
            self._proxy()

    def log_message(self, fmt, *args):
        pass


class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), EgressHandler)
    print(f"Python egress 已启动: http://127.0.0.1:{PORT}")
    print("上游由请求头 %s 指定；仅供网关使用" % TARGET_HEADER)
    print("Ctrl+C 停止")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n停止")
        srv.shutdown()

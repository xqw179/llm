"""Merge Gateway 本地反代（纯 Python 标准库，无第三方依赖）

绕过 Cloudflare 对 Node/curl TLS 指纹的拦截：Python 的 HTTP 栈不被
Cloudflare bot 防护拦截，可稳定转发。

用法：
    python mgw_proxy.py [port]        默认端口 8788
    ZCode baseURL 填: http://127.0.0.1:8788/v1

支持流式响应（SSE）：当上游返回 200 且 text/event-stream 时逐块透传。
错误响应（4xx/5xx）整体读取后原样透传，不做流式处理。
"""
import http.client
import http.server
import hmac
import os
import socketserver
import ssl
import sys
import urllib.parse

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8788
UPSTREAM = os.environ.get("LOCAL_LLM_GATEWAY_MGW_UPSTREAM",
                          "https://api-gateway.merge.dev")
MGW_AUTH_ENV = "LOCAL_LLM_GATEWAY_MGW_TOKEN"
MGW_AUTH_HEADER = "X-Local-LLM-Gateway-MGW-Token"
MGW_AUTH_TOKEN = os.environ.get(MGW_AUTH_ENV, "")
MGW_PROXY_ENV = "LOCAL_LLM_GATEWAY_MGW_PROXY"

# 剥离 ZCode 注入的会被 Cloudflare 拦截的指纹头
STRIP = {"user-agent", "http-referer", "x-title", "x-zcode", "host",
         "content-length", "accept-encoding", "connection"}

BROWSER_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
              "AppleWebKit/537.36 (KHTML, like Gecko) "
              "Chrome/126.0.0.0 Safari/537.36")


def _split_upstream(url):
    parsed = urllib.parse.urlsplit(url)
    scheme = parsed.scheme or "https"
    host = parsed.hostname or "api-gateway.merge.dev"
    port = parsed.port or (443 if scheme == "https" else 80)
    path = parsed.path or "/"
    if parsed.query:
        path += "?" + parsed.query
    return scheme, host, port, path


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

    优先级与旧版 urllib 的行为对齐：先看网关显式注入的
    LOCAL_LLM_GATEWAY_MGW_PROXY（split 模式走这条），再回落 HTTP(S)_PROXY
    （proxy-all 模式启动脚本会把前者清空、只设后者）。少了这个回落，
    proxy-all 模式下会退化成直连，被 Cloudflare 403 拦掉。
    """
    for name in (MGW_PROXY_ENV, "HTTPS_PROXY", "https_proxy",
                 "HTTP_PROXY", "http_proxy"):
        value = os.environ.get(name, "").strip()
        if value:
            return "" if host and _bypass_proxy(host) else value
    return ""


def _open_upstream(method, path, headers, body):
    """向上游发起请求，返回 (response, error)。

    用 http.client 而非 urllib.request：实测 urllib 经本地代理读 SSE 流时
    会在收到 1-2 个 chunk 后抛 IncompleteRead（上游其实还在发），http.client
    走同一条代理隧道则能完整读完。20 次对照：urllib 1 成 19 败，http.client
    20 成 0 败。

    连接/握手阶段的失败不向上抛：反代自己的异常只会给客户端一个没有 body 的
    500，网关侧无法区分"上游 5xx"和"连不上"，错误分类会退化成 network。
    这里返回 (None, err) 让调用方回一个带 JSON 的 502，至少可读、可归类。
    """
    scheme, host, port, _ = _split_upstream(UPSTREAM)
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
                # ——隧道里再套 TLS 会把 http 上游打成握手失败。这条分支以前缺失，
                # 后果是所有 http:// 上游在配了代理时稳定 502。
                conn = http.client.HTTPConnection(
                    parsed.hostname, parsed.port or 80, timeout=300)
                target = "http://" + authority + path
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


class ProxyHandler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _proxy(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None

        fwd_headers = {}
        for k, v in self.headers.items():
            if k.lower() in STRIP:
                continue
            fwd_headers[k] = v
        fwd_headers["User-Agent"] = BROWSER_UA
        fwd_headers["Accept"] = "application/json, text/event-stream"

        _, _, _, upstream_path = _split_upstream(UPSTREAM + self.path)
        conn, open_err = _open_upstream(self.command, upstream_path,
                                        fwd_headers, body)
        if conn is None:
            # 连不上游（代理挂了 / TLS 被重置）。给一个带 JSON body 的 502：
            # 网关的 classifyUpstream 会按 5xx 记为可重试的 upstream_5xx，
            # 比一个空 500 更可读，也不会被误判成 4xx 而拒绝故障转移。
            payload = ('{"error": {"message": "merge upstream unreachable: %s", '
                       '"type": "mgw_upstream_unreachable"}}'
                       % type(open_err).__name__).encode()
            self.send_response(502)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(payload)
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
        supplied = self.headers.get(MGW_AUTH_HEADER, "")
        authenticated = bool(MGW_AUTH_TOKEN) and hmac.compare_digest(supplied, MGW_AUTH_TOKEN)
        if not authenticated:
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        body = b"mgw-proxy-ok"
        self.send_response(200)
        self.send_header("Content-Type", "text/plain")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_GET(self):
        if self.path.split("?", 1)[0] == "/__mgw_ping":
            self._ping()
        else:
            self._proxy()

    def log_message(self, fmt, *args):
        pass


class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True


if __name__ == "__main__":
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), ProxyHandler)
    print(f"Merge Gateway 反代已启动: http://127.0.0.1:{PORT}/v1 -> {UPSTREAM}")
    print(f"ZCode baseURL 填: http://127.0.0.1:{PORT}/v1")
    print("Ctrl+C 停止")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n停止")
        srv.shutdown()

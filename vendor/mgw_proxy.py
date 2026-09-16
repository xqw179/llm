"""Merge Gateway 本地反代（纯 Python 标准库，无第三方依赖）

绕过 Cloudflare 对 Node/curl TLS 指纹的拦截：Python urllib 的 HTTP 栈
不被 Cloudflare bot 防护拦截，可稳定转发。

用法：
    python mgw_proxy.py [port]        默认端口 8788
    ZCode baseURL 填: http://127.0.0.1:8788/v1

支持流式响应（SSE）：当上游返回 200 且 text/event-stream 时逐块透传。
错误响应（4xx/5xx）整体读取后原样透传，不做流式处理。
"""
import http.server
import hmac
import os
import socketserver
import sys
import urllib.request
import urllib.error

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8788
UPSTREAM = os.environ.get("LOCAL_LLM_GATEWAY_MGW_UPSTREAM",
                          "https://api-gateway.merge.dev")
MGW_AUTH_ENV = "LOCAL_LLM_GATEWAY_MGW_TOKEN"
MGW_AUTH_HEADER = "X-Local-LLM-Gateway-MGW-Token"
MGW_AUTH_TOKEN = os.environ.get(MGW_AUTH_ENV, "")

# 剥离 ZCode 注入的会被 Cloudflare 拦截的指纹头
STRIP = {"user-agent", "http-referer", "x-title", "x-zcode", "host",
         "content-length", "accept-encoding"}

BROWSER_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
              "AppleWebKit/537.36 (KHTML, like Gecko) "
              "Chrome/126.0.0.0 Safari/537.36")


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

        url = UPSTREAM + self.path
        req = urllib.request.Request(url, data=body, method=self.command,
                                     headers=fwd_headers)

        # HTTPError 也算合法响应（带 status/headers/body），统一处理
        try:
            resp = urllib.request.urlopen(req, timeout=300)
        except urllib.error.HTTPError as e:
            resp = e

        status = resp.status
        ctype = resp.headers.get("Content-Type") or ""
        # 只有 2xx 且确实是 SSE 才走流式；错误响应一律整体透传
        is_stream = (200 <= status < 300) and ("text/event-stream" in ctype)

        # 透传响应头（跳过 hop-by-hop / 会让 BaseHTTPRequestHandler 困惑的）
        skip = {"transfer-encoding", "connection", "content-length",
                "content-encoding"}
        out_headers = []
        for k, v in resp.headers.items():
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
                    chunk = resp.read(4096)
                    if not chunk:
                        break
                    self.wfile.write(b"%x\r\n" % len(chunk) + chunk + b"\r\n")
                    self.wfile.flush()
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
            except (ConnectionError, BrokenPipeError):
                pass
        else:
            data = resp.read()
            self.send_response(status)
            for k, v in out_headers:
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)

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

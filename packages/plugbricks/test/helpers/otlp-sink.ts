// A receiver of OTLP/HTTP for the observability end-to-end tests (D58), standing for the company's collector: it answers every
// export with 200 and prints what it was sent, one line each, so that a test can read it in the log of its container.
// A receiver that answers every OTLP/HTTP export with 200 and says what it was sent: the path, the content type, and whether
// the protobuf names the router and the platform (their strings are in the body in clear).
export const sinkScript = (platform: string) => `
import gzip
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

class Sink(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_GET(self):
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"ok")
    def do_POST(self):
        if (self.headers.get("transfer-encoding") or "").lower() == "chunked":
            body = b""
            while True:
                size = int(self.rfile.readline().strip() or b"0", 16)
                if size == 0:
                    self.rfile.readline()
                    break
                body += self.rfile.read(size)
                self.rfile.readline()
        else:
            body = self.rfile.read(int(self.headers.get("content-length", 0)))
        if self.headers.get("content-encoding") == "gzip":
            body = gzip.decompress(body)
        print("EXPORT path=%s type=%s router=%s namespace=%s enc=%s len=%d head=%r" % (
            self.path, self.headers.get("content-type"), b"router" in body, b"service.namespace" in body and b"${platform}" in body,
            self.headers.get("content-encoding"), len(body), body[:160],
        ), flush=True)
        self.send_response(200)
        self.send_header("content-type", "application/x-protobuf")
        self.send_header("content-length", "0")
        self.end_headers()

ThreadingHTTPServer(("0.0.0.0", 4318), Sink).serve_forever()
`;

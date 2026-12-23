# SPDX-FileCopyrightText: 2026 Michael Resch
# SPDX-License-Identifier: EUPL-1.2
"""A made-up camera on 127.0.0.1 for test_service.c. Prints its port, ends with stdin."""
import http.server
import os
import sys
import threading
import time

accounts = {}
lock = threading.Lock()
counters = {"connections": 0}


class Camera(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def setup(self):
        super().setup()
        with lock:
            counters["connections"] += 1

    def log_message(self, *args):
        pass

    def answer(self, code, body, ctype="text/plain", headers=()):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for key, value in headers:
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def partial(self, seconds, length=True):
        """A file that never gets complete; without a length it is sent in chunks."""
        self.send_response(200)
        self.send_header("Content-Type", "video/x-matroska")
        self.send_header(*(("Content-Length", "100000") if length else ("Transfer-Encoding", "chunked")))
        self.end_headers()
        self.wfile.write(b"A" * 1000 if length else b"4\r\nAAAA\r\n")
        self.wfile.flush()
        time.sleep(seconds)
        self.close_connection = True

    def handle_any(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        auth = self.headers.get("Authorization", "")
        path = self.path
        if auth.startswith("Basic"):
            return self.answer(200, b"PASSWORD LEAKED")
        if not auth.startswith("Digest"):
            basic = "recordingid=basic" in path
            challenge = 'Basic realm="x"' if basic else 'Digest realm="x", nonce="abc", qop="auth"'
            return self.answer(401, b"", headers=[("WWW-Authenticate", challenge)])
        if "filename=cut" in path:
            return self.partial(0)
        if "filename=chunkcut" in path:
            return self.partial(0, length=False)
        if "filename=stall" in path:
            return self.partial(25)
        if "filename=error" in path:
            return self.answer(200, b"<error/>", "text/xml")
        if "exportrecording.cgi" in path:
            return self.answer(200, b"MKV" * 100, "video/x-matroska")
        if "recordingid=slow" in path:
            time.sleep(1)
            return self.answer(200, b"slow")
        if "recordingid=connections" in path:
            return self.answer(200, str(counters["connections"]).encode())
        if "recordingid=html" in path:
            return self.answer(200, b"<script>alert(1)</script>", "text/html")
        if path.startswith("/axis-cgi/pwdgrp.cgi"):
            fields = dict(p.split("=", 1) for p in body.split("&"))
            with lock:
                if fields["action"] == "add":
                    accounts[fields["user"]] = fields["sgrp"]
                else:
                    accounts.pop(fields["user"], None)
            return self.answer(200, b"OK")
        if "group=Image.Accounts" in path:
            return self.answer(200, ",".join(sorted(accounts)).encode())
        if "basicdeviceinfo" in path:
            return self.answer(200, b'{"data":{"propertyList":{"ProdFullName":"AXIS Test","Version":"12.11.1"}}}',
                               "application/json")
        if "NbrOfViews" in path:
            return self.answer(200, b"root.Properties.Image.NbrOfViews=3\n")
        if "Properties.PTZ" in path:
            return self.answer(200, b"root.Properties.PTZ.PTZ=yes\n")
        if "rtspwssession" in path:
            return self.answer(200, b"token123")
        if "/axis-cgi/ntp.cgi" in path:
            return self.answer(200, b'{"data":{}}', "application/json")
        return self.answer(200, ("ok " + body).encode())

    do_GET = do_POST = handle_any


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Camera)
server.daemon_threads = True
print(server.server_address[1], flush=True)
threading.Thread(target=lambda: (sys.stdin.read(), os._exit(0)), daemon=True).start()
server.serve_forever()

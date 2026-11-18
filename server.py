#!/usr/bin/env python3
"""貴賓報到系統：校內網路伺服器。

只用 Python 內建模組，不需安裝任何套件。
提供網頁檔案，並讓同一個網路內的平板即時同步；資料存在 data/ 資料夾。

用法：python3 server.py [埠號]   （預設 8080）
      python3 server.py --info   只列出連線網址，不啟動
"""
import json
import os
import queue
import re
import socket
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(ROOT, "data")
ARGS = [a for a in sys.argv[1:] if not a.startswith("--")]
PORT = int(ARGS[0]) if ARGS else 8080

STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/config.js": ("config.js", "text/javascript; charset=utf-8"),
}
EVENT_PATH = re.compile(r"^/api/events/([A-Za-z0-9_-]{6,40})(/stream)?$")
MAX_BODY = 5 * 1024 * 1024

lock = threading.Lock()
subscribers = {}  # 活動代碼 -> [queue.Queue, ...]


def event_file(event_id):
    return os.path.join(DATA, event_id + ".json")


def load(event_id):
    try:
        with open(event_file(event_id), encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, ValueError):
        return None


def save(event_id, data):
    os.makedirs(DATA, exist_ok=True)
    tmp = event_file(event_id) + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    os.replace(tmp, event_file(event_id))  # 先寫暫存檔再替換，避免寫到一半斷電而損毀


def apply_paths(data, updates):
    """updates 形如 {"guests/abc/checkedInAt": 123}；值為 null 代表刪除。"""
    for path, value in updates.items():
        keys = path.split("/")
        node = data
        for key in keys[:-1]:
            if not isinstance(node.get(key), dict):
                node[key] = {}
            node = node[key]
        if value is None:
            node.pop(keys[-1], None)
        else:
            node[keys[-1]] = value


class Handler(BaseHTTPRequestHandler):
    server_version = "VipCheckin/1.0"

    def log_message(self, *args):  # 不在終端機洗版
        pass

    def send_body(self, status, body, ctype="application/json; charset=utf-8"):
        if not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = self.path.split("?")[0]
        if path in STATIC:
            name, ctype = STATIC[path]
            with open(os.path.join(ROOT, name), "rb") as f:
                return self.send_body(200, f.read(), ctype)
        if path == "/api/ping":
            return self.send_body(200, {"ok": True})
        m = EVENT_PATH.match(path)
        if m and m.group(2):
            return self.stream(m.group(1))
        self.send_body(404, {"error": "not found"})

    def do_POST(self):
        m = EVENT_PATH.match(self.path.split("?")[0])
        if not m or m.group(2):
            return self.send_body(404, {"error": "not found"})
        length = int(self.headers.get("Content-Length") or 0)
        if not 0 < length <= MAX_BODY:
            return self.send_body(413, {"error": "bad size"})
        try:
            updates = json.loads(self.rfile.read(length))
            if not isinstance(updates, dict):
                raise ValueError
        except ValueError:
            return self.send_body(400, {"error": "bad json"})
        event_id = m.group(1)
        with lock:
            data = load(event_id) or {}
            apply_paths(data, updates)
            save(event_id, data)
            message = json.dumps(data, ensure_ascii=False)
            for q in subscribers.get(event_id, []):
                q.put(message)
        self.send_body(200, {"ok": True})

    def stream(self, event_id):
        """Server-Sent Events：連上時先送目前資料，之後每次異動再送一次。"""
        q = queue.Queue()
        with lock:
            subscribers.setdefault(event_id, []).append(q)
            q.put(json.dumps(load(event_id), ensure_ascii=False))
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()
            while True:
                try:
                    chunk = "data: " + q.get(timeout=15) + "\n\n"
                except queue.Empty:
                    chunk = ": keepalive\n\n"
                self.wfile.write(chunk.encode("utf-8"))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionError, OSError):
            pass
        finally:
            with lock:
                subscribers[event_id].remove(q)


def lan_ip():
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("10.255.255.255", 1))  # 不會真的送出封包，只用來查出對外的網路介面
        return s.getsockname()[0]
    except OSError:
        return None
    finally:
        s.close()


def print_urls():
    host = socket.gethostname().split(".")[0]
    ip = lan_ip()
    print("  這台電腦：  http://localhost:%d" % PORT)
    if ip:
        print("  平板請開：  http://%s:%d" % (ip, PORT))
    print("  或用名稱：  http://%s.local:%d" % (host, PORT))


def main():
    if "--info" in sys.argv:
        return print_urls()

    class Server(ThreadingHTTPServer):
        daemon_threads = True

    try:
        httpd = Server(("0.0.0.0", PORT), Handler)
    except OSError:
        print("埠號 %d 已被占用，系統可能已經在執行中。" % PORT)
        sys.exit(1)

    print("貴賓報到系統已啟動（關閉這個視窗即停止）\n")
    print_urls()
    print("\n平板需與這台電腦連到同一個網路。資料存放於 data/ 資料夾。")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")


if __name__ == "__main__":
    main()

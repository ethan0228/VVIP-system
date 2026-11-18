#!/usr/bin/env python3
"""貴賓報到系統：校內網路伺服器。

只用 Python 內建模組，不需安裝任何套件。
提供網頁檔案，並讓同一個網路內的平板即時同步；資料存在 data/ 資料夾。

每個活動有自己的密碼；另有一組系統管理者密碼，可管理所有活動。
密碼只以加鹽雜湊存在 data/_auth.json，不會出現在活動資料中。

用法：python3 server.py [埠號]        （預設 8080）
      python3 server.py --info        只列出連線網址，不啟動
      python3 server.py --reset-admin 清除系統管理者密碼（忘記密碼時使用）
"""
import hashlib
import hmac
import copy
import json
import os
import queue
import re
import secrets
import socket
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlsplit

VERSION = "1.2.0"
ROOT = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(ROOT, "data")
AUTH_FILE = os.path.join(DATA, "_auth.json")
ARGS = [a for a in sys.argv[1:] if not a.startswith("--")]
PORT = int(ARGS[0]) if ARGS else 8080

STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
    "/config.js": ("config.js", "text/javascript; charset=utf-8"),
}
EVENT_ID = r"([A-Za-z0-9_-]{6,40})"
R_EVENT = re.compile(r"^/api/events/%s$" % EVENT_ID)
R_EVENT_SUB = re.compile(r"^/api/events/%s/(info|stream|login|password|rosters|import-roster)$" % EVENT_ID)
R_ADMIN_EVENT = re.compile(r"^/api/admin/events/%s$" % EVENT_ID)
R_ADMIN_EVENT_ACT = re.compile(r"^/api/admin/events/%s/(copy|to-roster)$" % EVENT_ID)
R_ROSTER = re.compile(r"^/api/admin/rosters/%s$" % EVENT_ID)
ROSTERS = os.path.join(DATA, "rosters")
STATUS_FIELDS = ("checkedInAt", "introducedAt", "proxy")
MAX_BODY = 5 * 1024 * 1024
MIN_PASSWORD = 4
TOKEN_DAYS = 14          # 平板輸入一次密碼後可使用的天數
MAX_FAILS, LOCK_SECONDS = 5, 30
KICK = object()          # 通知連線中的裝置中斷（密碼變更、活動刪除）

lock = threading.Lock()
subscribers = {}  # 活動代碼 -> [queue.Queue, ...]
fails = {}        # 來源 IP -> [失敗次數, 鎖定到期時間]


# ---------- 檔案 ----------
def write_json(path, data, private=False):
    os.makedirs(DATA, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False)
    if private:
        os.chmod(tmp, 0o600)
    os.replace(tmp, path)  # 先寫暫存檔再替換，避免寫到一半斷電而損毀


def event_file(event_id):
    return os.path.join(DATA, event_id + ".json")


def load(event_id):
    try:
        with open(event_file(event_id), encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, ValueError):
        return None


def load_auth():
    try:
        with open(AUTH_FILE, encoding="utf-8") as f:
            data = json.load(f)
    except (FileNotFoundError, ValueError):
        data = {}
    changed = "secret" not in data
    data.setdefault("secret", secrets.token_hex(32))
    data.setdefault("admin", None)
    data.setdefault("events", {})
    if changed:
        write_json(AUTH_FILE, data, private=True)
    return data


auth = None  # 啟動時載入


def save_auth():
    write_json(AUTH_FILE, auth, private=True)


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


# ---------- 密碼與通行證 ----------
def hash_password(password, salt=None):
    salt = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt), 200_000)
    return {"salt": salt, "hash": digest.hex()}


def password_ok(record, password):
    if not record or not isinstance(password, str):
        return False
    return hmac.compare_digest(hash_password(password, record["salt"])["hash"], record["hash"])


def record_for(scope):
    return auth["admin"] if scope == "admin" else auth["events"].get(scope)


def sign(scope, expires, record):
    # 簽章包含密碼雜湊：密碼一變更，舊通行證全部失效
    msg = "%s.%d.%s" % (scope, expires, record["hash"])
    return hmac.new(bytes.fromhex(auth["secret"]), msg.encode(), hashlib.sha256).hexdigest()[:40]


def make_token(scope):
    expires = int(time.time()) + TOKEN_DAYS * 86400
    return "%s.%d.%s" % (scope, expires, sign(scope, expires, record_for(scope)))


def token_ok(token, scope):
    try:
        t_scope, t_exp, t_sig = token.rsplit(".", 2)
        expires = int(t_exp)
    except (AttributeError, ValueError):
        return False
    record = record_for(scope)
    if t_scope != scope or expires < time.time() or not record:
        return False
    return hmac.compare_digest(t_sig, sign(scope, expires, record))


def valid_password(pw):
    return isinstance(pw, str) and len(pw) >= MIN_PASSWORD


def kick(event_id=None):
    """中斷指定活動（或全部活動）的即時連線，讓裝置重新驗證。呼叫時需持有 lock。"""
    for eid, queues in subscribers.items():
        if event_id is None or eid == event_id:
            for q in queues:
                q.put(KICK)


# ---------- 名單庫 ----------
def roster_file(roster_id):
    return os.path.join(ROSTERS, roster_id + ".json")


def load_roster(roster_id):
    try:
        with open(roster_file(roster_id), encoding="utf-8") as f:
            return json.load(f)
    except (FileNotFoundError, ValueError):
        return None


def save_roster(roster_id, data):
    os.makedirs(ROSTERS, exist_ok=True)
    data["updatedAt"] = int(time.time() * 1000)
    write_json(roster_file(roster_id), data)


def roster_ids():
    return sorted(f[:-5] for f in os.listdir(ROSTERS) if f.endswith(".json")) if os.path.isdir(ROSTERS) else []


def new_id():
    return secrets.token_urlsafe(9).replace("-", "x").replace("_", "y")


def clean_guests(guests):
    """複製名單時去掉報到、介紹、代理紀錄。"""
    out = {}
    for gid, g in (guests or {}).items():
        if isinstance(g, dict):
            out[gid] = {k: v for k, v in g.items() if k not in STATUS_FIELDS}
    return out


def merge_guests(target, source):
    """把 source（名單庫）的貴賓併入 target（活動）。
    姓名＋單位相同視為重複而略過；類別依名稱對應，沒有的類別會以名單庫的權重新增。"""
    cats = target.setdefault("categories", {})
    guests = target.setdefault("guests", {})
    by_name = {c.get("name"): cid for cid, c in cats.items() if isinstance(c, dict)}
    src_cats = source.get("categories") or {}
    existing = {(g.get("name"), g.get("org") or "") for g in guests.values() if isinstance(g, dict)}
    added = skipped = new_cats = 0
    now = int(time.time() * 1000)
    for g in (source.get("guests") or {}).values():
        if not isinstance(g, dict) or not g.get("name"):
            continue
        key = (g.get("name"), g.get("org") or "")
        if key in existing:
            skipped += 1
            continue
        existing.add(key)
        guest = {k: g[k] for k in ("name", "title", "org", "note", "weight") if g.get(k) not in (None, "")}
        src_cat = src_cats.get(g.get("cat")) if g.get("cat") else None
        if isinstance(src_cat, dict) and src_cat.get("name"):
            name = src_cat["name"]
            if name not in by_name:
                cid = secrets.token_hex(3)
                cats[cid] = {"name": name, "weight": src_cat.get("weight", 50)}
                by_name[name] = cid
                new_cats += 1
            guest["cat"] = by_name[name]
        guest["createdAt"] = now
        guests[secrets.token_hex(5)] = guest
        added += 1
    return {"added": added, "skipped": skipped, "newCats": new_cats}


def roster_summary(roster_id):
    data = load_roster(roster_id) or {}
    return {
        "id": roster_id,
        "name": data.get("name") or "",
        "guests": len(data.get("guests") or {}),
        "updatedAt": data.get("updatedAt"),
    }


def event_summary(event_id):
    data = load(event_id) or {}
    guests = (data.get("guests") or {}).values()
    try:
        updated = int(os.path.getmtime(event_file(event_id)) * 1000)
    except OSError:
        updated = None
    return {
        "id": event_id,
        "name": data.get("name") or "",
        "createdAt": data.get("createdAt"),
        "updatedAt": updated,
        "guests": len(guests),
        "checkedIn": sum(1 for g in guests if g.get("checkedInAt")),
        "introduced": sum(1 for g in guests if g.get("introducedAt")),
        "hasPassword": event_id in auth["events"],
    }


class ApiError(Exception):
    def __init__(self, status, error, **extra):
        super().__init__(error)
        self.status, self.body = status, {"error": error, **extra}


# ---------- HTTP ----------
class Handler(BaseHTTPRequestHandler):
    server_version = "VipCheckin/" + VERSION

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

    # 共用工具
    def parts(self):
        u = urlsplit(self.path)
        return u.path, parse_qs(u.query)

    def token(self):
        h = self.headers.get("Authorization", "")
        if h.startswith("Bearer "):
            return h[7:].strip()
        return (self.parts()[1].get("t") or [""])[0]

    def is_admin(self):
        return token_ok(self.token(), "admin")

    def can_access(self, event_id):
        return self.is_admin() or token_ok(self.token(), event_id)

    def require_admin(self):
        if not self.is_admin():
            raise ApiError(401, "unauthorized")

    def require_event(self, event_id):
        if not os.path.exists(event_file(event_id)):
            raise ApiError(404, "not found")
        if not self.can_access(event_id):
            raise ApiError(401, "unauthorized")

    def json_body(self):
        length = int(self.headers.get("Content-Length") or 0)
        if not 0 < length <= MAX_BODY:
            raise ApiError(413, "bad size")
        try:
            body = json.loads(self.rfile.read(length))
        except ValueError:
            raise ApiError(400, "bad json")
        if not isinstance(body, dict):
            raise ApiError(400, "bad json")
        return body

    def check_login(self, scope, password):
        """比對密碼；同一來源連續錯誤 5 次會鎖定 30 秒。"""
        ip = self.client_address[0]
        with lock:
            count, until = fails.get(ip, (0, 0))
            if until > time.time():
                raise ApiError(429, "locked", wait=int(until - time.time()) + 1)
            record = record_for(scope)
        if password_ok(record, password):
            with lock:
                fails.pop(ip, None)
            return
        with lock:
            count += 1
            fails[ip] = (0, time.time() + LOCK_SECONDS) if count >= MAX_FAILS else (count, 0)
        raise ApiError(403, "wrong password")

    def route(self, method):
        try:
            self.dispatch(method)
        except ApiError as e:
            self.send_body(e.status, e.body)

    def do_GET(self):
        self.route("GET")

    def do_POST(self):
        self.route("POST")

    def do_DELETE(self):
        self.route("DELETE")

    def dispatch(self, method):
        path, _ = self.parts()

        if method == "GET" and path in STATIC:
            name, ctype = STATIC[path]
            with open(os.path.join(ROOT, name), "rb") as f:
                return self.send_body(200, f.read(), ctype)
        if method == "GET" and path == "/api/ping":
            return self.send_body(200, {"ok": True, "secure": True, "version": VERSION})

        # ---- 活動 ----
        if method == "POST" and path == "/api/events":
            body = self.json_body()
            name, password, data = str(body.get("name") or "").strip(), body.get("password"), body.get("data")
            if not name:
                raise ApiError(400, "name required")
            if not valid_password(password):
                raise ApiError(400, "password too short", min=MIN_PASSWORD)
            data = data if isinstance(data, dict) else {}
            data["name"] = name
            data.setdefault("createdAt", int(time.time() * 1000))
            record = hash_password(password)
            with lock:
                event_id = secrets.token_urlsafe(9).replace("-", "x").replace("_", "y")
                write_json(event_file(event_id), data)
                auth["events"][event_id] = record
                save_auth()
                token = make_token(event_id)
            return self.send_body(200, {"id": event_id, "token": token})

        m = R_EVENT.match(path)
        if m and method == "POST":
            event_id = m.group(1)
            updates = self.json_body()
            with lock:
                self.require_event(event_id)
                data = load(event_id) or {}
                apply_paths(data, updates)
                write_json(event_file(event_id), data)
                message = json.dumps(data, ensure_ascii=False)
                for q in subscribers.get(event_id, []):
                    q.put(message)
            return self.send_body(200, {"ok": True})

        m = R_EVENT_SUB.match(path)
        if m:
            event_id, action = m.groups()
            exists = os.path.exists(event_file(event_id))
            if action == "info" and method == "GET":
                data = load(event_id) or {}
                return self.send_body(200, {
                    "exists": exists,
                    "name": data.get("name") or "",
                    "hasPassword": event_id in auth["events"],
                    "authorized": exists and self.can_access(event_id),
                    "asAdmin": exists and self.is_admin() and not token_ok(self.token(), event_id),
                })
            if action == "stream" and method == "GET":
                self.require_event(event_id)
                return self.stream(event_id)
            if action == "login" and method == "POST":
                if not exists:
                    raise ApiError(404, "not found")
                if event_id not in auth["events"]:
                    raise ApiError(409, "no password")
                self.check_login(event_id, self.json_body().get("password"))
                return self.send_body(200, {"token": make_token(event_id)})
            if action == "rosters" and method == "GET":
                self.require_event(event_id)
                rosters = sorted((roster_summary(r) for r in roster_ids()), key=lambda r: r["name"])
                return self.send_body(200, {"rosters": rosters})
            if action == "import-roster" and method == "POST":
                self.require_event(event_id)
                roster_id = str(self.json_body().get("rosterId") or "")
                roster = load_roster(roster_id) if re.fullmatch(r"[A-Za-z0-9_-]{6,40}", roster_id) else None
                if not roster:
                    raise ApiError(404, "roster not found")
                with lock:
                    data = load(event_id) or {}
                    result = merge_guests(data, roster)
                    write_json(event_file(event_id), data)
                    message = json.dumps(data, ensure_ascii=False)
                    for q in subscribers.get(event_id, []):
                        q.put(message)
                return self.send_body(200, result)
            if action == "password" and method == "POST":
                self.require_event(event_id)
                password = self.json_body().get("password")
                if not valid_password(password):
                    raise ApiError(400, "password too short", min=MIN_PASSWORD)
                record = hash_password(password)
                with lock:
                    auth["events"][event_id] = record
                    save_auth()
                    kick(event_id)
                    token = make_token(event_id)
                return self.send_body(200, {"token": token})

        # ---- 系統管理 ----
        if path == "/api/admin/status" and method == "GET":
            return self.send_body(200, {
                "configured": bool(auth["admin"]),
                "authorized": self.is_admin(),
                "local": self.client_address[0] in ("127.0.0.1", "::1"),
            })
        if path == "/api/admin/setup" and method == "POST":
            # 第一次設定只能在主機本身操作，避免同網路的其他人搶先設定
            if self.client_address[0] not in ("127.0.0.1", "::1"):
                raise ApiError(403, "local only")
            password = self.json_body().get("password")
            if not valid_password(password):
                raise ApiError(400, "password too short", min=MIN_PASSWORD)
            record = hash_password(password)
            with lock:
                if auth["admin"]:
                    raise ApiError(409, "already configured")
                auth["admin"] = record
                save_auth()
                token = make_token("admin")
            return self.send_body(200, {"token": token})
        if path == "/api/admin/login" and method == "POST":
            if not auth["admin"]:
                raise ApiError(409, "not configured")
            self.check_login("admin", self.json_body().get("password"))
            return self.send_body(200, {"token": make_token("admin")})
        if path == "/api/admin/password" and method == "POST":
            self.require_admin()
            password = self.json_body().get("password")
            if not valid_password(password):
                raise ApiError(400, "password too short", min=MIN_PASSWORD)
            record = hash_password(password)
            with lock:
                auth["admin"] = record
                save_auth()
                kick()
                token = make_token("admin")
            return self.send_body(200, {"token": token})
        if path == "/api/admin/events" and method == "GET":
            self.require_admin()
            ids = sorted(f[:-5] for f in os.listdir(DATA) if f.endswith(".json") and not f.startswith("_")) if os.path.isdir(DATA) else []
            events = [event_summary(i) for i in ids]
            events.sort(key=lambda e: e["updatedAt"] or 0, reverse=True)
            return self.send_body(200, {"events": events})
        m = R_ADMIN_EVENT_ACT.match(path)
        if m and method == "POST":
            self.require_admin()
            event_id, action = m.groups()
            src = load(event_id)
            if src is None:
                raise ApiError(404, "not found")
            body = self.json_body()
            name = str(body.get("name") or "").strip()
            if not name:
                raise ApiError(400, "name required")
            now = int(time.time() * 1000)
            if action == "copy":
                password = body.get("password")
                if not valid_password(password):
                    raise ApiError(400, "password too short", min=MIN_PASSWORD)
                data = {
                    "name": name,
                    "createdAt": now,
                    "categories": copy.deepcopy(src.get("categories") or {}),
                    "guests": clean_guests(src.get("guests")),
                }
                record = hash_password(password)
                with lock:
                    new = new_id()
                    write_json(event_file(new), data)
                    auth["events"][new] = record
                    save_auth()
                return self.send_body(200, {"id": new})
            roster = {
                "name": name,
                "createdAt": now,
                "categories": copy.deepcopy(src.get("categories") or {}),
                "guests": clean_guests(src.get("guests")),
            }
            with lock:
                new = new_id()
                save_roster(new, roster)
            return self.send_body(200, {"id": new})

        # ---- 名單庫（系統管理者） ----
        if path == "/api/admin/rosters" and method == "GET":
            self.require_admin()
            rosters = sorted((roster_summary(r) for r in roster_ids()), key=lambda r: r["updatedAt"] or 0, reverse=True)
            return self.send_body(200, {"rosters": rosters})
        if path == "/api/admin/rosters" and method == "POST":
            self.require_admin()
            name = str(self.json_body().get("name") or "").strip()
            if not name:
                raise ApiError(400, "name required")
            now = int(time.time() * 1000)
            with lock:
                new = new_id()
                save_roster(new, {"name": name, "createdAt": now, "categories": {}, "guests": {}})
            return self.send_body(200, {"id": new})
        m = R_ROSTER.match(path)
        if m:
            self.require_admin()
            roster_id = m.group(1)
            if method == "GET":
                data = load_roster(roster_id)
                if data is None:
                    raise ApiError(404, "not found")
                return self.send_body(200, data)
            if method == "POST":
                updates = self.json_body()
                with lock:
                    data = load_roster(roster_id)
                    if data is None:
                        raise ApiError(404, "not found")
                    apply_paths(data, updates)
                    save_roster(roster_id, data)
                return self.send_body(200, data)
            if method == "DELETE":
                with lock:
                    try:
                        os.remove(roster_file(roster_id))
                    except FileNotFoundError:
                        raise ApiError(404, "not found")
                return self.send_body(200, {"ok": True})

        m = R_ADMIN_EVENT.match(path)
        if m and method == "DELETE":
            self.require_admin()
            event_id = m.group(1)
            with lock:
                try:
                    os.remove(event_file(event_id))
                except FileNotFoundError:
                    raise ApiError(404, "not found")
                auth["events"].pop(event_id, None)
                save_auth()
                kick(event_id)
            return self.send_body(200, {"ok": True})

        raise ApiError(404, "not found")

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
                    item = q.get(timeout=15)
                    if item is KICK:
                        break
                    chunk = "data: " + item + "\n\n"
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
    print("  系統管理：  http://localhost:%d/#/admin" % PORT)


def main():
    global auth
    if "--info" in sys.argv:
        return print_urls()
    auth = load_auth()
    if "--reset-admin" in sys.argv:
        auth["admin"] = None
        save_auth()
        print("已清除系統管理者密碼。請重新啟動伺服器（或重新執行安裝檔），再到系統管理頁設定新密碼。")
        return

    class Server(ThreadingHTTPServer):
        daemon_threads = True

    try:
        httpd = Server(("0.0.0.0", PORT), Handler)
    except OSError:
        print("埠號 %d 已被占用，系統可能已經在執行中。" % PORT)
        sys.exit(1)

    print("VVIP-System V%s版 by Ethan\n" % VERSION.rsplit(".", 1)[0] + "貴賓報到系統 v%s 已啟動（關閉這個視窗即停止）\n" % VERSION)
    print_urls()
    print("\n平板需與這台電腦連到同一個網路。資料存放於 data/ 資料夾。")
    if not auth["admin"]:
        print("尚未設定系統管理者密碼，請先開啟上方「系統管理」網址設定。")
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")


if __name__ == "__main__":
    main()

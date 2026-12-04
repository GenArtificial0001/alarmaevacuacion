#!/usr/bin/env python3
"""Servidor del Plan de Evacuación.

Solo usa la librería estándar de Python (sin pip install):
  * HTTP + API JSON          -> http.server
  * Tiempo real a los celus  -> Server-Sent Events (/api/events)
  * Base de datos            -> SQLite (archivo data/evac.db)
  * Sirve la PWA             -> carpeta static/

Uso:
    python server.py                       # http://0.0.0.0:8000
    python server.py --port 8443 --cert cert.pem --key key.pem   # HTTPS directo

Variables de entorno: EVAC_ADMIN_CODE, EVAC_LEADER_CODE, EVAC_DB, EVAC_LOG
"""
import argparse
import base64
import json
import math
import mimetypes
import os
import queue
import re
import secrets
import sqlite3
import ssl
import threading
import time
import unicodedata
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

BASE = Path(__file__).resolve().parent
STATIC = BASE / "static"
DB_PATH = os.environ.get("EVAC_DB", str(BASE / "data" / "evac.db"))
ADMIN_CODE = os.environ.get("EVAC_ADMIN_CODE", "admin")
LEADER_CODE = os.environ.get("EVAC_LEADER_CODE", "lider")
# Orígenes web que pueden usar la API desde otro sitio (p. ej. la app en GitHub Pages).
# Ejemplo: EVAC_CORS_ORIGIN="https://genartificial0001.github.io"   (varios separados por coma; "*" = cualquiera)
CORS_ORIGINS = {o.strip().rstrip("/") for o in os.environ.get("EVAC_CORS_ORIGIN", "").split(",") if o.strip()}
MAX_BODY = 3 * 1024 * 1024
KINDS = {"incendio", "derrame", "sismo", "gas", "amenaza", "medica", "otro"}

mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("text/javascript", ".js")

SCHEMA = """
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, name_norm TEXT, phone TEXT DEFAULT '',
  role TEXT DEFAULT 'user', token TEXT UNIQUE,
  lat REAL, lng REAL, acc REAL, loc_at REAL, battery REAL, charging INTEGER DEFAULT 0,
  last_seen REAL, safe INTEGER DEFAULT 0, safe_point_id INTEGER, safe_manual INTEGER DEFAULT 0,
  safe_at REAL, created REAL);
CREATE TABLE IF NOT EXISTS points(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, lat REAL, lng REAL, radius REAL DEFAULT 40, note TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS dependents(
  id INTEGER PRIMARY KEY AUTOINCREMENT, leader_id INTEGER, name TEXT, name_norm TEXT,
  user_id INTEGER, safe INTEGER DEFAULT 0, safe_point_id INTEGER);
CREATE TABLE IF NOT EXISTS alarms(
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT, message TEXT, drill INTEGER DEFAULT 0,
  by_user INTEGER, by_name TEXT, lat REAL, lng REAL, started REAL, ended REAL, ended_by TEXT);
CREATE TABLE IF NOT EXISTS chat(
  id INTEGER PRIMARY KEY AUTOINCREMENT, alarm_id INTEGER, user_id INTEGER, name TEXT,
  text TEXT, ts REAL, system INTEGER DEFAULT 0);
"""

LOCK = threading.RLock()
DB = None


# --------------------------------------------------------------------- base de datos
def db_init(path=None):
    global DB
    path = path or DB_PATH
    if path != ":memory:":
        Path(path).parent.mkdir(parents=True, exist_ok=True)
    DB = sqlite3.connect(path, check_same_thread=False)
    DB.row_factory = sqlite3.Row
    if path != ":memory:":
        DB.execute("PRAGMA journal_mode=WAL")
    DB.executescript(SCHEMA)
    DB.commit()


def q(sql, args=()):
    with LOCK:
        return [dict(r) for r in DB.execute(sql, args).fetchall()]


def q1(sql, args=()):
    rows = q(sql, args)
    return rows[0] if rows else None


def x(sql, args=()):
    with LOCK:
        cur = DB.execute(sql, args)
        DB.commit()
        return cur.lastrowid


def norm(s):
    s = unicodedata.normalize("NFKD", s or "")
    s = "".join(ch for ch in s if not unicodedata.combining(ch))
    return re.sub(r"\s+", " ", s).strip().lower()


def haversine(lat1, lng1, lat2, lng2):
    r = 6371000.0
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp, dl = p2 - p1, math.radians(lng2 - lng1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * r * math.asin(math.sqrt(a))


# --------------------------------------------------------------------- tiempo real (SSE)
class Client:
    def __init__(self, user_id):
        self.user_id = user_id
        self.q = queue.Queue(maxsize=300)
        self.closed = False


CLIENTS = set()
CLIENTS_LOCK = threading.Lock()
CONNECTED = {}          # user_id -> nº de conexiones abiertas
DIRTY = set()           # usuarios que cambiaron; se envían en lote cada 2 s


def publish(ev, only_user=None):
    data = "data: " + json.dumps(ev, separators=(",", ":")) + "\n\n"
    with CLIENTS_LOCK:
        for c in list(CLIENTS):
            if only_user is not None and c.user_id != only_user:
                continue
            try:
                c.q.put_nowait(data)
            except queue.Full:
                c.closed = True
                CLIENTS.discard(c)


def flush_dirty():
    with LOCK:
        ids = list(DIRTY)
        DIRTY.clear()
    if not ids:
        return
    alarm_on = active_alarm() is not None
    marks = ",".join("?" * len(ids))
    users = [pub_user(u, alarm_on) for u in q(f"SELECT * FROM users WHERE id IN ({marks})", ids)]
    publish({"type": "users", "users": users, "counts": counts()})


def flusher():
    while True:
        time.sleep(2)
        try:
            flush_dirty()
        except Exception as e:  # noqa: BLE001
            print("flusher:", e)


# --------------------------------------------------------------------- dominio
def active_alarm():
    return q1("SELECT * FROM alarms WHERE ended IS NULL ORDER BY id DESC LIMIT 1")


def pub_user(u, alarm_on):
    online = u["id"] in CONNECTED or (time.time() - (u["last_seen"] or 0) < 90)
    d = {k: u[k] for k in ("id", "name", "role", "battery", "charging", "safe", "safe_point_id", "safe_manual")}
    d["online"] = online
    d["lat"] = u["lat"] if alarm_on else None
    d["lng"] = u["lng"] if alarm_on else None
    d["loc_at"] = u["loc_at"] if alarm_on else None
    return d


def counts():
    users = q("SELECT safe, safe_point_id FROM users")
    deps = q("SELECT safe, safe_point_id FROM dependents WHERE user_id IS NULL")
    total = len(users) + len(deps)
    safe = sum(1 for r in users + deps if r["safe"])
    by_point = {}
    for r in users + deps:
        if r["safe"]:
            k = str(r["safe_point_id"] or 0)
            by_point[k] = by_point.get(k, 0) + 1
    return {"total": total, "safe": safe, "unsafe": total - safe, "by_point": by_point}


def chat_add(text, user=None, system=False):
    alarm = active_alarm()
    now = time.time()
    uid = user["id"] if user else None
    name = user["name"] if user else "Sistema"
    cid = x("INSERT INTO chat(alarm_id,user_id,name,text,ts,system) VALUES(?,?,?,?,?,?)",
            (alarm["id"] if alarm else None, uid, name, text, now, 1 if system else 0))
    msg = {"id": cid, "user_id": uid, "name": name, "text": text, "ts": now, "system": 1 if system else 0}
    publish({"type": "chat", "msg": msg})
    return msg


def evaluate_safe(u, lat, lng):
    """Marca a salvo si está dentro del radio de un punto; con histéresis para evitar rebotes de GPS."""
    pts = q("SELECT * FROM points")
    if not pts:
        return
    best = min(pts, key=lambda p: haversine(lat, lng, p["lat"], p["lng"]))
    dist = haversine(lat, lng, best["lat"], best["lng"])
    if dist <= best["radius"]:
        if not u["safe"] or u["safe_point_id"] != best["id"]:
            x("UPDATE users SET safe=1, safe_point_id=?, safe_at=? WHERE id=?", (best["id"], time.time(), u["id"]))
    elif u["safe"] and not u["safe_manual"]:
        cur = next((p for p in pts if p["id"] == u["safe_point_id"]), None)
        if cur is None or haversine(lat, lng, cur["lat"], cur["lng"]) > cur["radius"] * 1.6:
            x("UPDATE users SET safe=0, safe_point_id=NULL WHERE id=?", (u["id"],))


def link_dependents(user):
    """Si un líder ya tenía a esta persona en su lista (sin celular), se vincula para contarla una sola vez."""
    rows = q("SELECT id, leader_id FROM dependents WHERE user_id IS NULL AND name_norm=?", (user["name_norm"],))
    for r in rows:
        x("UPDATE dependents SET user_id=? WHERE id=?", (user["id"], r["id"]))
    return [r["leader_id"] for r in rows]


# --------------------------------------------------------------------- API
class ApiError(Exception):
    def __init__(self, status, msg):
        super().__init__(msg)
        self.status, self.msg = status, msg


class Ctx:
    def __init__(self, user, body, groups, query):
        self.user, self.body, self.groups, self.query = user, body, groups, query


def num(v, lo, hi, what):
    try:
        v = float(v)
    except (TypeError, ValueError):
        raise ApiError(400, f"{what} inválido")
    if not (lo <= v <= hi) or v != v:
        raise ApiError(400, f"{what} fuera de rango")
    return v


def api_register(c):
    b = c.body
    name = (b.get("name") or "").strip()[:60]
    if len(name) < 2:
        raise ApiError(400, "Escribí tu nombre y apellido")
    phone = re.sub(r"[^\d+]", "", b.get("phone") or "")[:20]
    code = (b.get("code") or "").strip()
    role = None
    if code:
        if code == ADMIN_CODE:
            role = "admin"
        elif code == LEADER_CODE:
            role = "leader"
        else:
            raise ApiError(403, "Código incorrecto")
    with LOCK:
        ex = q1("SELECT * FROM users WHERE name_norm=? AND phone=?", (norm(name), phone))
        if ex:  # misma persona reinstalando: retoma su sesión
            if role and (ex["role"] == "user" or role == "admin"):
                x("UPDATE users SET role=? WHERE id=?", (role, ex["id"]))
            ex = q1("SELECT * FROM users WHERE id=?", (ex["id"],))
            return {"token": ex["token"], "user": me_view(ex)}
        token = secrets.token_urlsafe(24)
        uid = x("INSERT INTO users(name,name_norm,phone,role,token,created,last_seen) VALUES(?,?,?,?,?,?,?)",
                (name, norm(name), phone, role or "user", token, time.time(), time.time()))
        user = q1("SELECT * FROM users WHERE id=?", (uid,))
        leaders = link_dependents(user)
    DIRTY.add(uid)
    for lid in leaders:
        publish({"type": "deps", "users": [lid]})
    return {"token": token, "user": me_view(user)}


def me_view(u):
    return {"id": u["id"], "name": u["name"], "role": u["role"], "phone": u["phone"]}


def api_state(c):
    u = c.user
    alarm = active_alarm()
    alarm_on = alarm is not None
    users = [pub_user(r, alarm_on) for r in q("SELECT * FROM users ORDER BY name")]
    deps = q("SELECT * FROM dependents WHERE leader_id=? ORDER BY name", (u["id"],))
    led_by = q("""SELECT d.id, d.leader_id, l.name AS leader_name FROM dependents d
                  JOIN users l ON l.id=d.leader_id WHERE d.user_id=?""", (u["id"],))
    chat = q("SELECT * FROM (SELECT * FROM chat ORDER BY id DESC LIMIT 80) ORDER BY id")
    return {"me": me_view(u), "alarm": alarm, "points": q("SELECT * FROM points ORDER BY id"),
            "users": users, "deps": deps, "led_by": led_by, "counts": counts(),
            "chat": chat, "now": time.time()}


def api_location(c):
    u, b = c.user, c.body
    sets, args = ["last_seen=?"], [time.time()]
    if b.get("battery") is not None:
        sets += ["battery=?", "charging=?"]
        args += [num(b["battery"], 0, 1, "batería"), 1 if b.get("charging") else 0]
    alarm = active_alarm()
    if alarm and b.get("lat") is not None and b.get("lng") is not None:
        lat, lng = num(b["lat"], -90, 90, "lat"), num(b["lng"], -180, 180, "lng")
        acc = float(b.get("acc") or 0)
        sets += ["lat=?", "lng=?", "acc=?", "loc_at=?"]
        args += [lat, lng, acc, time.time()]
        x(f"UPDATE users SET {','.join(sets)} WHERE id=?", args + [u["id"]])
        evaluate_safe(q1("SELECT * FROM users WHERE id=?", (u["id"],)), lat, lng)
    else:
        x(f"UPDATE users SET {','.join(sets)} WHERE id=?", args + [u["id"]])
    DIRTY.add(u["id"])
    return {"ok": True, "alarm": alarm is not None}


def api_alarm_start(c):
    u, b = c.user, c.body
    kind = b.get("kind") if b.get("kind") in KINDS else "otro"
    msg = (b.get("message") or "").strip()[:200]
    drill = 1 if b.get("drill") else 0
    label = ("SIMULACRO · " if drill else "") + kind.upper()
    with LOCK:
        cur = active_alarm()
        if cur:
            chat_add(f"{u['name']} reportó otro peligro: {label} {msg}".strip(), system=True)
            publish({"type": "alarm", "alarm": cur, "re_alert": True, "counts": counts()})
            return {"alarm": cur, "already": True}
        lat = lng = None
        if b.get("lat") is not None and b.get("lng") is not None:
            lat, lng = num(b["lat"], -90, 90, "lat"), num(b["lng"], -180, 180, "lng")
        aid = x("INSERT INTO alarms(kind,message,drill,by_user,by_name,lat,lng,started) VALUES(?,?,?,?,?,?,?,?)",
                (kind, msg, drill, u["id"], u["name"], lat, lng, time.time()))
        x("UPDATE users SET safe=0, safe_point_id=NULL, safe_manual=0, safe_at=NULL, lat=NULL, lng=NULL, loc_at=NULL")
        x("UPDATE dependents SET safe=0, safe_point_id=NULL")
        alarm = q1("SELECT * FROM alarms WHERE id=?", (aid,))
        chat_add(f"🚨 {u['name']} activó la alarma: {label}. {msg}".strip(), system=True)
    publish({"type": "alarm", "alarm": alarm, "re_alert": False, "counts": counts()})
    return {"alarm": alarm, "already": False}


def api_alarm_end(c):
    with LOCK:
        cur = active_alarm()
        if not cur:
            raise ApiError(409, "No hay una alarma activa")
        x("UPDATE alarms SET ended=?, ended_by=? WHERE id=?", (time.time(), c.user["name"], cur["id"]))
        cnt = counts()
        chat_add(f"✅ Alarma finalizada por {c.user['name']}. A salvo: {cnt['safe']} de {cnt['total']}.", system=True)
        cur = q1("SELECT * FROM alarms WHERE id=?", (cur["id"],))
    publish({"type": "alarm_end", "alarm": cur, "counts": cnt})
    return {"alarm": cur, "counts": cnt}


def api_safe(c):
    u, b = c.user, c.body
    if b.get("safe"):
        pid = None
        cur = q1("SELECT * FROM users WHERE id=?", (u["id"],))
        pts = q("SELECT * FROM points")
        if b.get("point_id") and any(p["id"] == b["point_id"] for p in pts):
            pid = b["point_id"]
        elif pts and cur["lat"] is not None:
            pid = min(pts, key=lambda p: haversine(cur["lat"], cur["lng"], p["lat"], p["lng"]))["id"]
        x("UPDATE users SET safe=1, safe_manual=1, safe_point_id=?, safe_at=? WHERE id=?", (pid, time.time(), u["id"]))
    else:
        x("UPDATE users SET safe=0, safe_manual=0, safe_point_id=NULL WHERE id=?", (u["id"],))
    DIRTY.add(u["id"])
    flush_dirty()
    return {"ok": True}


def point_fields(b):
    name = (b.get("name") or "").strip()[:60]
    if not name:
        raise ApiError(400, "El punto necesita un nombre")
    return (name, num(b.get("lat"), -90, 90, "lat"), num(b.get("lng"), -180, 180, "lng"),
            num(b.get("radius", 40), 5, 2000, "radio"), (b.get("note") or "")[:200])


def points_changed():
    publish({"type": "points", "points": q("SELECT * FROM points ORDER BY id")})


def api_point_add(c):
    pid = x("INSERT INTO points(name,lat,lng,radius,note) VALUES(?,?,?,?,?)", point_fields(c.body))
    points_changed()
    return q1("SELECT * FROM points WHERE id=?", (pid,))


def api_point_edit(c):
    pid = int(c.groups[0])
    if not q1("SELECT id FROM points WHERE id=?", (pid,)):
        raise ApiError(404, "Punto inexistente")
    x("UPDATE points SET name=?, lat=?, lng=?, radius=?, note=? WHERE id=?", point_fields(c.body) + (pid,))
    points_changed()
    return q1("SELECT * FROM points WHERE id=?", (pid,))


def api_point_del(c):
    pid = int(c.groups[0])
    x("DELETE FROM points WHERE id=?", (pid,))
    x("UPDATE users SET safe=0, safe_point_id=NULL WHERE safe_point_id=? AND safe_manual=0", (pid,))
    points_changed()
    return {"ok": True}


def dep_changed(*user_ids):
    publish({"type": "deps", "users": [i for i in user_ids if i]})


def api_dep_add(c):
    u, b = c.user, c.body
    name = (b.get("name") or "").strip()[:60]
    uid = b.get("user_id")
    if uid:
        target = q1("SELECT * FROM users WHERE id=?", (uid,))
        if not target:
            raise ApiError(404, "Usuario inexistente")
        name = target["name"]
    elif len(name) < 2:
        raise ApiError(400, "Escribí el nombre de la persona")
    else:  # ¿ya tiene la app con ese nombre? se vincula para no contarla dos veces
        target = q1("SELECT * FROM users WHERE name_norm=?", (norm(name),))
        uid = target["id"] if target else None
    if uid and uid == u["id"]:
        raise ApiError(400, "No podés tenerte a cargo a vos mismo")
    if uid and q1("SELECT id FROM dependents WHERE leader_id=? AND user_id=?", (u["id"], uid)):
        raise ApiError(409, "Ya está en tu lista")
    did = x("INSERT INTO dependents(leader_id,name,name_norm,user_id) VALUES(?,?,?,?)",
            (u["id"], name, norm(name), uid))
    dep_changed(u["id"], uid)
    DIRTY.add(u["id"])
    return {"id": did, "linked": bool(uid)}


def api_dep_set(c):
    did = int(c.groups[0])
    d = q1("SELECT * FROM dependents WHERE id=? AND leader_id=?", (did, c.user["id"]))
    if not d:
        raise ApiError(404, "No está en tu lista")
    if d["user_id"]:
        raise ApiError(409, "Esta persona tiene la app: ella marca su propio estado")
    safe = 1 if c.body.get("safe") else 0
    me = q1("SELECT * FROM users WHERE id=?", (c.user["id"],))
    x("UPDATE dependents SET safe=?, safe_point_id=? WHERE id=?",
      (safe, (me["safe_point_id"] if safe else None), did))
    DIRTY.add(c.user["id"])
    dep_changed(c.user["id"])
    flush_dirty()
    return {"ok": True}


def api_dep_allsafe(c):
    me = q1("SELECT * FROM users WHERE id=?", (c.user["id"],))
    safe = 1 if c.body.get("safe", True) else 0
    x("UPDATE dependents SET safe=?, safe_point_id=? WHERE leader_id=? AND user_id IS NULL",
      (safe, me["safe_point_id"] if safe else None, me["id"]))
    dep_changed(me["id"])
    DIRTY.add(me["id"])
    flush_dirty()
    return {"ok": True}


def api_dep_del(c):
    did = int(c.groups[0])
    d = q1("SELECT * FROM dependents WHERE id=? AND leader_id=?", (did, c.user["id"]))
    if not d:
        raise ApiError(404, "No está en tu lista")
    x("DELETE FROM dependents WHERE id=?", (did,))
    dep_changed(c.user["id"], d["user_id"])
    DIRTY.add(c.user["id"])
    return {"ok": True}


def api_unlink(c):
    """La persona se desliga de su líder: pasa a contarse sola (una vez) como entidad propia."""
    did = c.body.get("dependent_id")
    d = q1("SELECT * FROM dependents WHERE id=? AND user_id=?", (did, c.user["id"]))
    if not d:
        raise ApiError(404, "No estás a cargo de nadie con ese vínculo")
    x("DELETE FROM dependents WHERE id=?", (did,))
    dep_changed(d["leader_id"], c.user["id"])
    chat_add(f"{c.user['name']} se desligó de su líder y ahora cuenta como persona independiente.", system=True)
    return {"ok": True}


def api_users(c):
    s = norm(c.query.get("q", [""])[0])
    if len(s) < 2:
        return []
    rows = q("SELECT id, name FROM users WHERE name_norm LIKE ? ORDER BY name LIMIT 10", (f"%{s}%",))
    return rows


def api_chat(c):
    text = (c.body.get("text") or "").strip()[:500]
    if not text:
        raise ApiError(400, "Mensaje vacío")
    return chat_add(text, user=c.user)


def api_ptt(c):
    b = c.body
    data = b.get("data") or ""
    mime = (b.get("mime") or "audio/webm")[:60]
    if not re.fullmatch(r"audio/[\w.+-]+(;[\w=.\-/ ]+)?", mime):
        raise ApiError(400, "Formato de audio inválido")
    if not data or len(data) > 2_000_000:
        raise ApiError(413, "Audio demasiado largo")
    publish({"type": "ptt", "from": c.user["id"], "name": c.user["name"], "mime": mime,
             "data": data, "ts": time.time()})
    return {"ok": True}


def api_leave(c):
    uid = c.user["id"]
    x("DELETE FROM dependents WHERE user_id=?", (uid,))
    x("DELETE FROM users WHERE id=?", (uid,))
    publish({"type": "refresh"})
    return {"ok": True}


def api_user_del(c):
    uid = int(c.groups[0])
    x("DELETE FROM dependents WHERE user_id=? OR leader_id=?", (uid, uid))
    x("DELETE FROM users WHERE id=?", (uid,))
    publish({"type": "refresh"})
    return {"ok": True}


def api_info(c):
    return {"app": "evacuacion", "alarm": active_alarm() is not None}


# (método, regex, función, nivel de acceso: None | user | leader | admin)
ROUTES = [
    ("GET", r"/api/info", api_info, None),
    ("POST", r"/api/register", api_register, None),
    ("GET", r"/api/state", api_state, "user"),
    ("POST", r"/api/location", api_location, "user"),
    ("POST", r"/api/alarm", api_alarm_start, "user"),
    ("POST", r"/api/alarm/end", api_alarm_end, "leader"),
    ("POST", r"/api/safe", api_safe, "user"),
    ("POST", r"/api/points", api_point_add, "leader"),
    ("PUT", r"/api/points/(\d+)", api_point_edit, "leader"),
    ("DELETE", r"/api/points/(\d+)", api_point_del, "leader"),
    ("POST", r"/api/dependents", api_dep_add, "leader"),
    ("POST", r"/api/dependents/allsafe", api_dep_allsafe, "leader"),
    ("PUT", r"/api/dependents/(\d+)", api_dep_set, "leader"),
    ("DELETE", r"/api/dependents/(\d+)", api_dep_del, "leader"),
    ("POST", r"/api/unlink", api_unlink, "user"),
    ("GET", r"/api/users", api_users, "user"),
    ("DELETE", r"/api/users/(\d+)", api_user_del, "admin"),
    ("POST", r"/api/chat", api_chat, "user"),
    ("POST", r"/api/ptt", api_ptt, "user"),
    ("POST", r"/api/leave", api_leave, "user"),
]
RANK = {"user": 1, "leader": 2, "admin": 3}


# --------------------------------------------------------------------- HTTP
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "Evacuacion/1.0"

    def log_message(self, fmt, *args):
        if os.environ.get("EVAC_LOG"):
            super().log_message(fmt, *args)

    def _send(self, status, body, ctype="application/json; charset=utf-8", extra=None):
        if not isinstance(body, (bytes, bytearray)):
            body = json.dumps(body, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in {**self._cors(), **(extra or {})}.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _cors(self):
        origin = (self.headers.get("Origin") or "").rstrip("/")
        if not origin or not (origin in CORS_ORIGINS or "*" in CORS_ORIGINS):
            return {}
        return {"Access-Control-Allow-Origin": origin, "Vary": "Origin",
                "Access-Control-Allow-Headers": "Authorization, Content-Type",
                "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
                "Access-Control-Max-Age": "600"}

    def do_OPTIONS(self):       # preflight de CORS
        self._send(204, b"", "text/plain")

    def _auth(self, query):
        tok = ""
        h = self.headers.get("Authorization", "")
        if h.lower().startswith("bearer "):
            tok = h[7:].strip()
        elif "token" in query:
            tok = query["token"][0]
        return q1("SELECT * FROM users WHERE token=?", (tok,)) if tok else None

    def _dispatch(self):
        url = urlparse(self.path)
        query = parse_qs(url.query)
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            self.close_connection = True
            return self._send(413, {"error": "Cuerpo demasiado grande"})
        raw = self.rfile.read(length) if length else b""
        if not url.path.startswith("/api/"):
            return self._static(url.path)
        try:
            body = json.loads(raw) if raw else {}
            if not isinstance(body, dict):
                raise ValueError
        except ValueError:
            return self._send(400, {"error": "JSON inválido"})
        if url.path == "/api/events":
            user = self._auth(query)
            if not user:
                return self._send(401, {"error": "Sesión inválida"})
            return self._sse(user)
        for method, pattern, fn, level in ROUTES:
            m = re.fullmatch(pattern, url.path)
            if m and method == self.command:
                user = self._auth(query)
                if level:
                    if not user:
                        return self._send(401, {"error": "Sesión inválida"})
                    if RANK[user["role"]] < RANK[level]:
                        return self._send(403, {"error": "Solo líderes o administradores"})
                try:
                    return self._send(200, fn(Ctx(user, body, m.groups(), query)))
                except ApiError as e:
                    return self._send(e.status, {"error": e.msg})
                except Exception as e:  # noqa: BLE001
                    print("ERROR", self.path, repr(e))
                    return self._send(500, {"error": "Error interno"})
        self._send(404, {"error": "No encontrado"})

    do_GET = do_POST = do_PUT = do_DELETE = do_HEAD = _dispatch

    def _static(self, path):
        if self.command not in ("GET", "HEAD"):
            return self._send(405, {"error": "Método no permitido"})
        rel = "index.html" if path in ("", "/") else path.lstrip("/")
        f = (STATIC / rel).resolve()
        if STATIC.resolve() not in f.parents or not f.is_file():
            return self._send(404, b"No encontrado", "text/plain; charset=utf-8")
        ctype = mimetypes.guess_type(f.name)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype.endswith(("json", "javascript")):
            ctype += "; charset=utf-8"
        extra = {"Service-Worker-Allowed": "/"} if f.name == "sw.js" else None
        self._send(200, f.read_bytes(), ctype, extra)

    def _sse(self, user):
        cl = Client(user["id"])
        with CLIENTS_LOCK:
            CLIENTS.add(cl)
            CONNECTED[user["id"]] = CONNECTED.get(user["id"], 0) + 1
        DIRTY.add(user["id"])
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.send_header("X-Accel-Buffering", "no")
            self.send_header("Connection", "keep-alive")
            for k, v in self._cors().items():
                self.send_header(k, v)
            self.end_headers()
            self.wfile.write(b"retry: 2000\n: ok\n\n")
            self.wfile.flush()
            while not cl.closed:
                try:
                    data = cl.q.get(timeout=15)
                except queue.Empty:
                    data = ": ka\n\n"
                self.wfile.write(data.encode())
                self.wfile.flush()
        except OSError:
            pass
        finally:
            with CLIENTS_LOCK:
                CLIENTS.discard(cl)
                n = CONNECTED.get(user["id"], 1) - 1
                if n <= 0:
                    CONNECTED.pop(user["id"], None)
                else:
                    CONNECTED[user["id"]] = n
            DIRTY.add(user["id"])
            self.close_connection = True


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 128


def make_server(host, port, cert=None, key=None):
    srv = Server((host, port), Handler)
    if cert and key:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(cert, key)
        srv.socket = ctx.wrap_socket(srv.socket, server_side=True)
    return srv


def main():
    ap = argparse.ArgumentParser(description="Servidor del Plan de Evacuación")
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", 8000)))
    ap.add_argument("--cert")
    ap.add_argument("--key")
    a = ap.parse_args()
    db_init()
    threading.Thread(target=flusher, daemon=True).start()
    srv = make_server(a.host, a.port, a.cert, a.key)
    proto = "https" if a.cert else "http"
    print(f"Evacuación escuchando en {proto}://{a.host}:{a.port}  (BD: {DB_PATH})")
    if ADMIN_CODE == "admin" or LEADER_CODE == "lider":
        print("⚠  Usá códigos propios: EVAC_ADMIN_CODE y EVAC_LEADER_CODE (ahora son los de ejemplo).")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nBye")


if __name__ == "__main__":
    main()

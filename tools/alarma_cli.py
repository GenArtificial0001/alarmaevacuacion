#!/usr/bin/env python3
"""Cliente Python para el servidor de evacuación (solo librería estándar).

Ejemplos:
  python tools/alarma_cli.py estado     --token XXXX
  python tools/alarma_cli.py alarma     --token XXXX --tipo incendio --mensaje "Humo en planta 2"
  python tools/alarma_cli.py fin        --token XXXX            (requiere token de líder/admin)
  python tools/alarma_cli.py demo --n 10 --lat -34.6037 --lng -58.3816 --codigo lider
      -> crea un punto de encuentro, registra N personas ficticias, dispara un simulacro y las
         hace caminar hacia el punto (para probar el mapa y los contadores).
El token es el que guarda la app en el celular (o el que devuelve /api/register).
"""
import argparse
import json
import math
import os
import random
import time
import urllib.error
import urllib.request


def call(url, method, path, body=None, token=None):
    req = urllib.request.Request(url + path, method=method, data=json.dumps(body or {}).encode() if method != "GET" else None)
    if token:
        req.add_header("Authorization", "Bearer " + token)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise SystemExit(f"Error {e.code}: {json.loads(e.read() or b'{}').get('error')}")


def move(lat, lng, tlat, tlng, meters):
    dy, dx = (tlat - lat) * 111320, (tlng - lng) * 111320 * math.cos(math.radians(lat))
    d = math.hypot(dx, dy)
    if d <= meters:
        return tlat, tlng
    return lat + dy / d * meters / 111320, lng + dx / d * meters / (111320 * math.cos(math.radians(lat)))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["estado", "alarma", "fin", "demo"])
    ap.add_argument("--url", default=os.environ.get("EVAC_URL", "http://127.0.0.1:8000"))
    ap.add_argument("--token", default=os.environ.get("EVAC_TOKEN"))
    ap.add_argument("--tipo", default="incendio")
    ap.add_argument("--mensaje", default="")
    ap.add_argument("--simulacro", action="store_true")
    ap.add_argument("--n", type=int, default=8)
    ap.add_argument("--lat", type=float, default=-34.6037)
    ap.add_argument("--lng", type=float, default=-58.3816)
    ap.add_argument("--codigo", default="lider")
    a = ap.parse_args()

    if a.cmd == "estado":
        s = call(a.url, "GET", "/api/state", token=a.token)
        c = s["counts"]
        print(f"Alarma: {s['alarm']['kind'] if s['alarm'] else 'no'} | A salvo {c['safe']} | Sin salvar {c['unsafe']} | Total {c['total']}")
        for u in s["users"]:
            print(f"  {'✔' if u['safe'] else '✖'} {u['name']}")
    elif a.cmd == "alarma":
        r = call(a.url, "POST", "/api/alarm", {"kind": a.tipo, "message": a.mensaje, "drill": a.simulacro}, a.token)
        print("Alarma ya activa" if r["already"] else "Alarma activada")
    elif a.cmd == "fin":
        r = call(a.url, "POST", "/api/alarm/end", {}, a.token)
        print("Alarma finalizada", r["counts"])
    else:
        boss = call(a.url, "POST", "/api/register", {"name": "Líder Demo", "code": a.codigo})
        pts = call(a.url, "GET", "/api/state", token=boss["token"])["points"]
        if not pts:
            call(a.url, "POST", "/api/points", {"name": "Punto A (demo)", "lat": a.lat, "lng": a.lng, "radius": 40}, boss["token"])
            pts = call(a.url, "GET", "/api/state", token=boss["token"])["points"]
        t = pts[0]
        people = []
        for i in range(a.n):
            r = call(a.url, "POST", "/api/register", {"name": f"Demo Persona {i+1}"})
            ang, d = random.random() * 6.28, random.uniform(80, 350)
            people.append({"token": r["token"], "lat": t["lat"] + math.sin(ang) * d / 111320,
                           "lng": t["lng"] + math.cos(ang) * d / (111320 * math.cos(math.radians(t["lat"]))), "speed": random.uniform(6, 14)})
        call(a.url, "POST", "/api/alarm", {"kind": a.tipo, "message": a.mensaje or "Simulacro de demostración", "drill": True}, boss["token"])
        print(f"Simulacro con {a.n} personas hacia '{t['name']}'. Ctrl+C para terminar.")
        try:
            while True:
                for p in people:
                    p["lat"], p["lng"] = move(p["lat"], p["lng"], t["lat"], t["lng"], p["speed"])
                    call(a.url, "POST", "/api/location", {"lat": p["lat"], "lng": p["lng"], "battery": random.uniform(.1, 1)}, p["token"])
                time.sleep(3)
        except KeyboardInterrupt:
            print("\nFin de la demo (la alarma sigue activa; terminala con el comando 'fin' o desde la app).")


if __name__ == "__main__":
    main()

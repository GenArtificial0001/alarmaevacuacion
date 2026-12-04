import json
import sys
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import server  # noqa: E402


class ApiTest(unittest.TestCase):
    def setUp(self):
        server.db_init(":memory:")       # base limpia en cada prueba

    @classmethod
    def setUpClass(cls):
        server.db_init(":memory:")
        cls.srv = server.make_server("127.0.0.1", 0)
        cls.base = f"http://127.0.0.1:{cls.srv.server_address[1]}"
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()

    def call(self, method, path, body=None, token=None):
        req = urllib.request.Request(self.base + path, method=method,
                                     data=json.dumps(body or {}).encode() if method != "GET" else None)
        if token:
            req.add_header("Authorization", "Bearer " + token)
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, json.loads(r.read())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read())

    def reg(self, name, code=""):
        st, d = self.call("POST", "/api/register", {"name": name, "code": code})
        self.assertEqual(st, 200, d)
        return d["token"], d["user"]["id"]

    def test_flujo_completo(self):
        lider, lid = self.reg("Laura Gómez", server.LEADER_CODE)
        ana, ana_id = self.reg("Ana Pérez")
        self.assertEqual(self.call("POST", "/api/register", {"name": "X", "code": "mal"})[0], 400)
        self.assertEqual(self.call("POST", "/api/register", {"name": "Xyz", "code": "mal"})[0], 403)

        # permisos: un usuario común no edita puntos
        pt = {"name": "Punto A", "lat": -34.6, "lng": -58.4, "radius": 50}
        self.assertEqual(self.call("POST", "/api/points", pt, ana)[0], 403)
        st, p = self.call("POST", "/api/points", pt, lider)
        self.assertEqual(st, 200)

        # persona a cargo sin celular + otra que luego instala la app
        self.assertEqual(self.call("POST", "/api/dependents", {"name": "Don Carlos"}, lider)[0], 200)
        self.assertEqual(self.call("POST", "/api/dependents", {"name": "Beatriz Soto"}, lider)[0], 200)
        bea, bea_id = self.reg("beatriz  SOTO")          # mismo nombre, otra grafía -> se vincula
        st, s = self.call("GET", "/api/state", None, lider)
        self.assertEqual(s["counts"]["total"], 4)        # Laura, Ana, Beatriz + Don Carlos (Beatriz no duplica)
        self.assertEqual(len(s["deps"]), 2)

        # alarma
        st, a = self.call("POST", "/api/alarm", {"kind": "incendio", "message": "Humo en planta 2"}, ana)
        self.assertEqual(st, 200)
        self.assertFalse(a["already"])
        self.assertTrue(self.call("POST", "/api/alarm", {"kind": "gas"}, ana)[1]["already"])
        self.assertEqual(self.call("POST", "/api/alarm/end", {}, ana)[0], 403)

        # Ana lejos: sigue sin salvar; luego llega al punto
        self.call("POST", "/api/location", {"lat": -34.61, "lng": -58.4, "battery": 0.15}, ana)
        self.assertEqual(self.call("GET", "/api/state", None, ana)[1]["counts"]["safe"], 0)
        self.call("POST", "/api/location", {"lat": -34.6001, "lng": -58.4001}, ana)
        st, s = self.call("GET", "/api/state", None, ana)
        self.assertEqual(s["counts"]["safe"], 1)
        me = next(u for u in s["users"] if u["id"] == ana_id)
        self.assertEqual(me["safe_point_id"], p["id"])
        self.assertEqual(me["battery"], 0.15)

        # la líder marca a Don Carlos (sin celular) a salvo; Beatriz (con app) no se puede marcar por ella
        deps = self.call("GET", "/api/state", None, lider)[1]["deps"]
        carlos = next(d for d in deps if d["user_id"] is None)
        beadep = next(d for d in deps if d["user_id"] == bea_id)
        self.assertEqual(self.call("PUT", f"/api/dependents/{carlos['id']}", {"safe": True}, lider)[0], 200)
        self.assertEqual(self.call("PUT", f"/api/dependents/{beadep['id']}", {"safe": True}, lider)[0], 409)
        self.assertEqual(self.call("GET", "/api/state", None, lider)[1]["counts"]["safe"], 2)

        # Beatriz se desliga: sigue contando una sola vez
        self.assertEqual(self.call("POST", "/api/unlink", {"dependent_id": beadep["id"]}, bea)[0], 200)
        s = self.call("GET", "/api/state", None, lider)[1]
        self.assertEqual(s["counts"]["total"], 4)
        self.assertEqual(len(s["deps"]), 1)

        # estoy a salvo manual + fin de alarma
        self.call("POST", "/api/safe", {"safe": True}, bea)
        self.assertEqual(self.call("GET", "/api/state", None, bea)[1]["counts"]["safe"], 3)
        st, e = self.call("POST", "/api/alarm/end", {}, lider)
        self.assertEqual(st, 200)
        self.assertIsNone(self.call("GET", "/api/state", None, ana)[1]["alarm"])
        # fuera de alarma no se exponen ubicaciones
        self.assertTrue(all(u["lat"] is None for u in self.call("GET", "/api/state", None, ana)[1]["users"]))

    def test_cors(self):
        origen = "https://ejemplo.github.io"

        def pedir(metodo, origin):
            req = urllib.request.Request(self.base + "/api/info", method=metodo)
            if origin:
                req.add_header("Origin", origin)
            with urllib.request.urlopen(req) as r:
                return r.status, r.headers.get("Access-Control-Allow-Origin")

        self.assertEqual(pedir("GET", origen)[1], None)            # sin configurar: no se permite
        server.CORS_ORIGINS.add(origen)
        try:
            self.assertEqual(pedir("GET", origen)[1], origen)
            self.assertEqual(pedir("OPTIONS", origen), (204, origen))   # preflight
            self.assertEqual(pedir("GET", "https://otro.com")[1], None)  # otro origen: no
        finally:
            server.CORS_ORIGINS.discard(origen)

    def test_sin_token(self):
        self.assertEqual(self.call("GET", "/api/state")[0], 401)

    def test_chat_y_static(self):
        t, _ = self.reg("Chat Tester")
        self.assertEqual(self.call("POST", "/api/chat", {"text": "hola"}, t)[0], 200)
        self.assertEqual(self.call("POST", "/api/chat", {"text": " "}, t)[0], 400)
        with self.assertRaises(urllib.error.HTTPError) as cm:      # no se sale de /static
            urllib.request.urlopen(self.base + "/..%2fserver.py")
        self.assertEqual(cm.exception.code, 404)


if __name__ == "__main__":
    unittest.main()

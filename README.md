# Plan de Evacuación — alarma, mapa en vivo, chat y radio

PWA (HTML + CSS + JavaScript, sin compilar) + servidor Python **sin dependencias** (solo librería estándar).

## Correr

```powershell
$env:EVAC_ADMIN_CODE  = "una-clave-tuya"     # código para ser administrador
$env:EVAC_LEADER_CODE = "otra-clave"         # código para ser líder de evacuación
python server.py --port 8000                 # abre http://localhost:8000
python -m unittest discover -s tests         # pruebas del servidor
python tools/alarma_cli.py demo --n 10       # simulacro con 10 personas ficticias
```

Base de datos: `data/evac.db` (SQLite, se crea sola). Cambiar con `EVAC_DB`.

## Qué hace
- **Alarma**: cualquiera la activa (incendio, derrame, sismo, gas, amenaza, médica, otro; o simulacro). Llega a todos por tiempo real: pantalla roja a pantalla completa, sirena, vibración, pantalla encendida y notificación.
- **GPS + mapa** (OpenStreetMap/Leaflet): al sonar la alarma se activa el GPS y todos se ven en vivo (verde = a salvo, rojo = sin salvar, gris = sin señal).
- **Contadores arriba**: a salvo (verde), sin salvar (rojo) y total. Cada punto muestra cuántos están a salvo ahí.
- **Puntos de encuentro**: líderes/admin los crean, mueven (arrastrando), editan y borran. Se marca a salvo automáticamente al entrar en el radio (o a mano con "Estoy a salvo").
- **Ruta** al punto más cercano (a pie, por calles con OSRM; si no hay internet, línea recta).
- **Personas a cargo**: los líderes cargan gente sin celular y la marcan a salvo. Si esa persona se registra con su nombre, se vincula y **se cuenta una sola vez**; puede **Desligarse** de su líder.
- **Chat** y **radio** (mantener apretado para hablar; todos lo escuchan).
- **Batería**: aviso cuando queda ≤ 20 % sin cargador y los demás ven el nivel de cada uno.
- Privacidad: fuera de una alarma el servidor no expone ubicaciones.

## Subirlo a un servidor
Hace falta **HTTPS** (GPS, notificaciones e instalación de la PWA lo exigen salvo en `localhost`).
Lo más simple: correr `python server.py --port 8000` detrás de Caddy, Nginx o un túnel (Cloudflare Tunnel) que ponga el certificado. Para Nginx, desactivar el buffering en `/api/events` (el servidor ya envía `X-Accel-Buffering: no`). Para probar con el celular sin servidor: un túnel HTTPS a tu PC.

## GitHub Pages (la app) + servidor aparte (la lógica)
GitHub Pages solo aloja archivos estáticos: sirve la **app** (carpeta `static/`) con HTTPS gratis, pero **no puede correr `server.py`**. El servidor va en otro lado (Render, un VPS, etc., con HTTPS).

1. En GitHub: **Settings → Pages → Build and deployment → Source: GitHub Actions**. El workflow `.github/workflows/pages.yml` publica `static/` en cada push.
2. Subí `server.py` a tu hosting y definí `EVAC_CORS_ORIGIN="https://genartificial0001.github.io"` (el sitio de Pages) además de los códigos de líder/admin.
3. En `static/config.js` poné la URL del servidor: `window.EVAC_API = "https://tu-servidor.onrender.com";` y hacé push.

La app queda en `https://genartificial0001.github.io/alarmaevacuacion/`. Si todo corre en el mismo servidor Python, dejá `EVAC_API` vacío y no hace falta CORS.

## Desplegar el servidor en Render
El archivo `render.yaml` ya describe el servicio (sin dependencias, disco persistente para la base SQLite y chequeo de salud en `/api/info`).

1. En https://dashboard.render.com: **New → Blueprint**, conectá este repositorio y aceptá el `render.yaml`.
2. Cuando lo pida, cargá `EVAC_ADMIN_CODE` y `EVAC_LEADER_CODE` con claves tuyas (no se guardan en el repositorio).
3. Al terminar, Render muestra la URL (algo como `https://evacuacion-server.onrender.com`). Probala: `<URL>/api/info` debe responder `{"app":"evacuacion",...}`.
4. Poné esa URL en `static/config.js` (`window.EVAC_API`) y hacé push: GitHub Pages se actualiza solo.

**Plan gratuito (el que trae `render.yaml`):** sirve para pruebas y simulacros. El servicio se duerme tras ~15 min sin tráfico (la primera alarma tarda ~30-60 s) y la base SQLite se borra en cada reinicio o deploy, así que hay que volver a registrarse. Para que no se duerma, un monitor gratuito (p. ej. UptimeRobot) que consulte `<URL>/api/info` cada 5 minutos.

**Uso real:** en `render.yaml` poné `plan: starter`, `EVAC_DB=/var/data/evac.db` y agregá un disco persistente:
```yaml
    disk:
      name: evac-data
      mountPath: /var/data
      sizeGB: 1
```
(Render solo ofrece discos en planes de pago.) Alternativa gratuita y persistente: una VM "Always Free" de Oracle Cloud con el `Dockerfile`.

**Otros hostings:** hay un `Dockerfile` (puerto `PORT`, base en `/data`, montá ahí un volumen). Para un servidor propio alcanza con `python server.py` detrás de Caddy/Nginx con HTTPS.

## Limitaciones reales de una web (importante)
Una PWA **no puede** forzar el sonido si el celular está en silencio, ni garantizar que corra siempre en segundo plano, ni saltarse el ahorro de batería o "No molestar". Lo que sí hace: sirena + vibración + pantalla encendida con la app abierta, "modo guardia" (audio casi inaudible para que el navegador no la duerma) y notificaciones. iPhone es más restrictivo (sin API de batería, sin vibración).
Para el comportamiento exacto que pedís (sonar en silencio, despertar el equipo, ponerse al frente, correr siempre) el siguiente paso es **envolver esta misma web en una app Android con Capacitor** (servicio en primer plano + notificación de pantalla completa + canal de alarma que pasa por silencio/No molestar). El frontend se reutiliza tal cual.

## Seguridad de esta primera versión
- Las sesiones son un token guardado en el celular; identificarse con nombre + teléfono es suficiente para un entorno interno, no para uso público.
- Cambiá los códigos por defecto (`admin` / `lider`).
- Pendiente: notificaciones push con el celular bloqueado (requiere `pywebpush`, no instalable hoy desde el repositorio interno de pip), límite de pedidos por usuario y panel de administración.

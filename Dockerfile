# Imagen mínima para cualquier hosting con contenedores (Fly.io, Railway, VPS, Azure, etc.)
FROM python:3.12-slim

WORKDIR /app
COPY server.py .
COPY static ./static

# La base de datos vive en /data: montá ahí un volumen persistente
ENV EVAC_DB=/data/evac.db \
    PORT=8000 \
    PYTHONUNBUFFERED=1
VOLUME /data
EXPOSE 8000

# Usuario sin privilegios
RUN useradd --create-home app && mkdir -p /data && chown app /data
USER app

CMD ["python", "server.py"]

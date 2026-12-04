"""Genera los íconos PNG de la PWA (solo librería estándar)."""
import struct
import zlib
from pathlib import Path


def png(size):
    rows = []
    c, tri = size / 2, size * 0.3
    for y in range(size):
        row = bytearray([0])
        for x in range(size):
            r, g, b = 19, 82, 216                        # fondo azul Ford
            dx, dy = x - c, y - c
            # signo de exclamación blanco
            bar = abs(dx) < size * 0.05 and -size * 0.25 < dy < size * 0.08
            dot = dx * dx + (dy - size * 0.2) ** 2 < (size * 0.06) ** 2
            ring = abs((dx * dx + dy * dy) ** 0.5 - size * 0.38) < size * 0.025
            if bar or dot or ring:
                r, g, b = 255, 255, 255
            row += bytes((r, g, b))
        rows.append(bytes(row))
    raw = zlib.compress(b"".join(rows), 9)

    def chunk(t, d):
        body = t + d
        return struct.pack(">I", len(d)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", raw) + chunk(b"IEND", b""))


out = Path(__file__).resolve().parent.parent / "static" / "icons"
out.mkdir(parents=True, exist_ok=True)
for s in (192, 512):
    (out / f"icon-{s}.png").write_bytes(png(s))
    print("ok", s)

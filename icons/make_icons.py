#!/usr/bin/env python3
"""Generate Series extension icons as RGBA PNGs with transparent rounded corners.
Pure stdlib (zlib + struct) so it runs anywhere — no Pillow/cairo needed."""
import zlib, struct, math

INK = (11, 11, 12)      # squircle fill
WHITE = (255, 255, 255) # play glyph
SS = 4                  # supersampling factor for anti-aliasing

def in_rounded_rect(x, y, w, h, r):
    cx = min(max(x, r), w - r)
    cy = min(max(y, r), h - r)
    dx, dy = x - cx, y - cy
    if r - 1e-9 <= 0:
        return 0 <= x <= w and 0 <= y <= h
    return (dx * dx + dy * dy) <= r * r

def in_triangle(px, py, a, b, c):
    def sign(p, q, r):
        return (px - r[0]) * (q[1] - r[1]) - (q[0] - r[0]) * (py - r[1])
    # barycentric sign test
    d1 = (px - b[0]) * (a[1] - b[1]) - (a[0] - b[0]) * (py - b[1])
    d2 = (px - c[0]) * (b[1] - c[1]) - (b[0] - c[0]) * (py - c[1])
    d3 = (px - a[0]) * (c[1] - a[1]) - (c[0] - a[0]) * (py - a[1])
    has_neg = (d1 < 0) or (d2 < 0) or (d3 < 0)
    has_pos = (d1 > 0) or (d2 > 0) or (d3 > 0)
    return not (has_neg and has_pos)

def render(size):
    r = 0.226 * size
    # play triangle vertices (optically centered)
    a = (0.40 * size, 0.33 * size)
    b = (0.40 * size, 0.67 * size)
    c = (0.695 * size, 0.50 * size)
    px = bytearray()
    for y in range(size):
        px.append(0)  # PNG filter type 0 for this row
        for x in range(size):
            ink_hits = tri_hits = total = 0
            for sy in range(SS):
                for sx in range(SS):
                    fx = x + (sx + 0.5) / SS
                    fy = y + (sy + 0.5) / SS
                    total += 1
                    if in_rounded_rect(fx, fy, size, size, r):
                        ink_hits += 1
                        if in_triangle(fx, fy, a, b, c):
                            tri_hits += 1
            if ink_hits == 0:
                px += bytes((0, 0, 0, 0))  # transparent corner
                continue
            alpha = int(round(255 * ink_hits / total))
            tri_cov = tri_hits / ink_hits
            rr = int(round(INK[0] * (1 - tri_cov) + WHITE[0] * tri_cov))
            gg = int(round(INK[1] * (1 - tri_cov) + WHITE[1] * tri_cov))
            bb = int(round(INK[2] * (1 - tri_cov) + WHITE[2] * tri_cov))
            px += bytes((rr, gg, bb, alpha))
    return bytes(px)

def write_png(path, size):
    raw = render(size)
    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data +
                struct.pack(">I", zlib.crc32(tag + data) & 0xffffffff))
    sig = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)  # 8-bit RGBA
    idat = zlib.compress(raw, 9)
    with open(path, "wb") as f:
        f.write(sig + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b""))
    print("wrote", path, size)

for s in (16, 32, 48, 128):
    write_png(f"icon{s}.png", s)

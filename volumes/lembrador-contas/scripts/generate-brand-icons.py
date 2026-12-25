#!/usr/bin/env python3
"""Gera todos os ícones do Lembrador de Contas a partir do mesmo desenho.

O desenho é o da marca (ver client/src/components/Brand.tsx e
src/public/brand/logo-mark.svg): recibo branco sobre gradiente violeta
(#7C3AED) -> fúcsia (#C026D3), com selo verde de "pago".

Uso:  python scripts/generate-brand-icons.py
Regenera, nos tamanhos já existentes:
  src/public/android/android-launchericon-*.png
  src/public/ios/*.png
  src/public/favicon.ico  (16/32/48/64/128/256)
"""
from PIL import Image, ImageDraw
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PUBLIC = os.path.join(ROOT, "src", "public")

START = (124, 58, 237)   # #7C3AED
END = (192, 38, 211)     # #C026D3
VIOLET = (124, 58, 237)
GREEN = (5, 102, 105)    # #059669


def gradient(size):
    """Gradiente diagonal START -> END, tamanho x tamanho."""
    px = []
    for y in range(size):
        for x in range(size):
            t = (x + y) / (2 * (size - 1))
            px.append(tuple(round(a + (b - a) * t) for a, b in zip(START, END)))
    return Image.frombytes("RGB", (size, size), bytes(b for p in px for b in p))


def draw_mark(size):
    """Desenha a marca no tamanho pedido (proporções do viewBox 64x64)."""
    s = size / 64.0
    img = gradient(size)
    d = ImageDraw.Draw(img)
    # Fundo arredondado (o gradiente inteiro é o fundo: ícones são quadrados).
    # Recibo branco com bordas inferiores em zigue-zague.
    receipt = [
        (22 * s, 14 * s), (42 * s, 14 * s), (42 * s, 46 * s),
        (38 * s, 43 * s), (34 * s, 46 * s), (30 * s, 43 * s),
        (26 * s, 46 * s), (22 * s, 43 * s),
    ]
    d.polygon(receipt, fill=(255, 255, 255))
    lw = max(1, round(3 * s))
    for x1, x2, y in [(27, 37, 22), (27, 37, 28), (27, 33, 34)]:
        d.line([(x1 * s, y * s), (x2 * s, y * s)], fill=VIOLET, width=lw)
    # Selo de "pago": círculo verde + check branco.
    cx, cy, r = 42 * s, 42 * s, 9 * s
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=GREEN,
              outline=(255, 255, 255), width=max(1, round(2 * s)))
    d.line([(37.2 * s, 42.2 * s), (40.4 * s, 45.4 * s), (46.8 * s, 38.6 * s)],
           fill=(255, 255, 255), width=max(1, round(3 * s)))
    return img


def main():
    for sub in ("android", "ios"):
        folder = os.path.join(PUBLIC, sub)
        for name in sorted(os.listdir(folder)):
            if not name.endswith(".png"):
                continue
            path = os.path.join(folder, name)
            size = Image.open(path).size[0]
            draw_mark(size).save(path, optimize=True)
            print(f"{path} ({size}x{size})")

    favicon_sizes = [(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
    icons = [draw_mark(n) for n, _ in favicon_sizes]
    icons[0].save(os.path.join(PUBLIC, "favicon.ico"), sizes=favicon_sizes)
    print(f"{os.path.join(PUBLIC, 'favicon.ico')} (16/32/48/64/128/256)")


if __name__ == "__main__":
    main()

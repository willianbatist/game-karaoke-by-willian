"""Gera native/Karaoke.Native/karaoke.ico (ícone do Karaoke.exe e da bandeja).

Uso (Pillow já vem no venv do worker):
    worker\\.venv\\Scripts\\python.exe native\\Karaoke.Native\\tools\\make_icon.py

Desenho: quadrado arredondado roxo (cor de destaque do app, #6c5ce7) com um microfone branco.
Desenhado em 1024 px e reduzido para cada tamanho (antisserrilhado).
"""

from pathlib import Path

from PIL import Image, ImageDraw

SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256]
OUT = Path(__file__).resolve().parent.parent / "karaoke.ico"


def draw(size: int = 1024) -> Image.Image:
    s = size
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))

    # Fundo: gradiente vertical recortado por um quadrado arredondado
    top, bottom = (0x8A, 0x7B, 0xF2), (0x4B, 0x3C, 0xC9)
    grad = Image.new("RGBA", (s, s))
    gd = ImageDraw.Draw(grad)
    for y in range(s):
        t = y / (s - 1)
        gd.line([(0, y), (s, y)], fill=tuple(round(a + (b - a) * t) for a, b in zip(top, bottom)) + (255,))
    mask = Image.new("L", (s, s), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, s - 1, s - 1], radius=int(s * 0.22), fill=255)
    img.paste(grad, (0, 0), mask)

    d = ImageDraw.Draw(img)
    white = (255, 255, 255, 255)

    # Cápsula do microfone
    w, h = s * 0.30, s * 0.42
    x, y = (s - w) / 2, s * 0.13
    d.rounded_rectangle([x, y, x + w, y + h], radius=w / 2, fill=white)

    # Suporte em U, haste e base
    stroke = int(s * 0.075)
    uw, uy, uh = s * 0.46, s * 0.28, s * 0.38
    d.arc([(s - uw) / 2, uy, (s + uw) / 2, uy + uh], start=0, end=180, fill=white, width=stroke)
    stem_top, stem_bottom = uy + uh - stroke / 2, s * 0.83
    d.line([(s / 2, stem_top), (s / 2, stem_bottom)], fill=white, width=stroke)
    d.line([(s * 0.33, stem_bottom), (s * 0.67, stem_bottom)], fill=white, width=stroke)
    # Pontas arredondadas
    r = stroke / 2
    for cx, cy in [(s * 0.33, stem_bottom), (s * 0.67, stem_bottom), ((s - uw) / 2 + r, uy + uh / 2), ((s + uw) / 2 - r, uy + uh / 2)]:
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=white)
    return img


def main() -> None:
    big = draw()
    frames = [big.resize((n, n), Image.LANCZOS) for n in SIZES]
    frames[-1].save(OUT, format="ICO", sizes=[(n, n) for n in SIZES], append_images=frames[:-1])
    print(f"Ícone gerado: {OUT} ({OUT.stat().st_size} bytes)")


if __name__ == "__main__":
    main()

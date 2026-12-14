"""Makes a Scryfall card image look like one of AJ's phone photos: sleeve edge, tilt, off framing, haze, glare,
colour cast, blur and JPEG. Shared by train.py (training) and build.py (self-check)."""
import io, random
import numpy as np
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter

REF_W, REF_H = 146, 204


def phone_photo(card, rng=random):
    W, H = 292, 408
    img = card.convert('RGB').resize((W, H), Image.BICUBIC)
    # a sleeve: a coloured or clear-ish border just outside the card
    if rng.random() < 0.7:
        pad = rng.randint(4, 14)
        col = rng.choice([(30, 120, 50), (20, 20, 20), (200, 200, 205), (40, 60, 140), (140, 30, 30), tuple(rng.randint(0, 255) for _ in range(3))])
        sl = Image.new('RGB', (W + 2 * pad, H + 2 * pad), col)
        sl.paste(img, (pad, pad))
        img = sl.resize((W, H)) if rng.random() < 0.3 else sl
    w0, h0 = img.size
    bg = Image.new('RGB', (int(w0 * 1.5), int(h0 * 1.5)), tuple(rng.randint(10, 120) for _ in range(3)))
    if rng.random() < 0.5:  # other cards in the pile behind
        d = ImageDraw.Draw(bg)
        for _ in range(rng.randint(1, 4)):
            x, y = rng.randint(0, bg.width), rng.randint(0, bg.height)
            d.rectangle((x, y, x + rng.randint(40, 200), y + rng.randint(40, 200)), fill=tuple(rng.randint(0, 255) for _ in range(3)))
    ox, oy = (bg.width - w0) // 2, (bg.height - h0) // 2
    bg.paste(img, (ox, oy))
    # where the app thinks the card is: the card itself, give or take (tilt, scale, shift)
    cx, cy = ox + w0 / 2, oy + h0 / 2
    s = rng.uniform(0.86, 1.12)
    hw, hh = W / 2 * s, H / 2 * s
    cx += rng.uniform(-0.06, 0.06) * W
    cy += rng.uniform(-0.06, 0.06) * H
    j = lambda: rng.uniform(-0.04, 0.04)
    quad = [(cx - hw + W * j(), cy - hh + H * j()), (cx - hw + W * j(), cy + hh + H * j()),
            (cx + hw + W * j(), cy + hh + H * j()), (cx + hw + W * j(), cy - hh + H * j())]
    img = bg.transform((W, H), Image.QUAD, [c for p in quad for c in p], Image.BICUBIC)
    img = ImageEnhance.Brightness(img).enhance(rng.uniform(0.55, 1.35))
    img = ImageEnhance.Contrast(img).enhance(rng.uniform(0.55, 1.15))
    img = ImageEnhance.Color(img).enhance(rng.uniform(0.6, 1.3))
    a = np.asarray(img, dtype=np.float32) * np.array([rng.uniform(0.8, 1.2) for _ in range(3)], dtype=np.float32)
    if rng.random() < 0.6:  # haze from the sleeve
        a = a * (1 - (h := rng.uniform(0.05, 0.4))) + h * rng.uniform(150, 240)
    img = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))
    for _ in range(rng.choice([0, 1, 1, 2])):  # glare
        g = Image.new('L', (W, H), 0)
        gx, gy, r = rng.uniform(0, W), rng.uniform(0, H), rng.uniform(20, 110)
        ImageDraw.Draw(g).ellipse((gx - r, gy - r * rng.uniform(0.3, 1), gx + r, gy + r * rng.uniform(0.3, 1)), fill=int(rng.uniform(70, 200)))
        img = Image.composite(Image.new('RGB', (W, H), (255, 255, 250)), img, g.filter(ImageFilter.GaussianBlur(r / 3)))
    if rng.random() < 0.15:  # foil rainbow sheen
        x = np.linspace(0, 6.28 * rng.uniform(0.5, 2), W)[None, :, None] + np.linspace(0, 3, H)[:, None, None]
        rb = (np.sin(x + np.array([0, 2.1, 4.2])) * 0.5 + 0.5) * 255
        img = Image.blend(img, Image.fromarray(rb.astype(np.uint8)), rng.uniform(0.08, 0.25))
    img = img.filter(ImageFilter.GaussianBlur(rng.uniform(0, 1.8)))
    buf = io.BytesIO()
    img.save(buf, 'JPEG', quality=rng.randint(30, 85))
    return Image.open(buf).convert('RGB').resize((REF_W, REF_H), Image.BILINEAR)

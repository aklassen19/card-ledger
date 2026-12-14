"""
Builds the AI art recognizer's files (experimental; runs on GitHub, see .github/workflows/embeddings.yml).

1. Downloads Scryfall's list of every unique card artwork and each one's small image (cached between runs).
2. Runs a small ready-made image model (no training) on the art box of each card, giving a list of numbers
   (an "embedding") per artwork. Similar art gives similar numbers.
3. Shrinks the numbers to EMB_DIMS with PCA and bakes that step into the model file, so the phone runs one model
   and gets the final numbers directly.
4. Writes public/emb/: model.onnx, emb.bin (int8, one row per artwork), cards.json, meta.json.
5. Self-check: makes camera-like copies (tilt, off outline, blur, light, colour cast, glare, JPEG) of a sample
   and reports how often the right artwork comes first / in the top 5. Saves those copies in emb-test/
   so other recognizers can be scored on exactly the same pictures.

The picture recipe must match src/embed.js in the app: card scaled to 146x204, art box cropped, resized to
256x192, values 0..1, RGB.
"""
import gzip, io, json, os, random, sys, time, hashlib
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import requests
import torch
import timm
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter

MODEL = os.environ.get('EMB_MODEL', 'mobilenetv3_large_100.ra_in1k')
# The trained network from train.py, if there is one: used as is (no PCA), at its own picture size.
WEIGHTS = os.environ.get('EMB_WEIGHTS') or ''
WEIGHTS = WEIGHTS if WEIGHTS and os.path.exists(WEIGHTS) else ''
DIMS = int(os.environ.get('EMB_DIMS', '256'))
LIMIT = int(os.environ.get('EMB_LIMIT') or 0) or None
OUT = 'public/emb'
TEST = 'emb-test'  # not published with the app
IMG_CACHE = '.emb-cache/img'
TAG = MODEL.replace('/', '_')
if WEIGHTS:
    TAG = 'ft-' + hashlib.sha1(open(WEIGHTS, 'rb').read()).hexdigest()[:12]
FEAT_CACHE = f'.emb-cache/feat-{TAG}.npz'
UA = {'User-Agent': 'CardLedger/1.0 (personal card collection app)', 'Accept': '*/*'}
SKIP_LAYOUTS = {'art_series', 'token', 'double_faced_token', 'emblem', 'vanguard', 'scheme', 'planar'}
REF_W, REF_H = 146, 204
ART = (0.08, 0.11, 0.84, 0.45)
IN_W, IN_H = (224, 168) if WEIGHTS else (256, 192)
torch.set_num_threads(os.cpu_count() or 4)


def summary(line):
    print(line, flush=True)
    p = os.environ.get('GITHUB_STEP_SUMMARY')
    if p:
        with open(p, 'a') as f:
            f.write(line + '\n')


def get(url, tries=5):
    for i in range(tries):
        try:
            r = requests.get(url, headers=UA, timeout=60)
            if r.status_code == 200:
                return r.content
            if r.status_code == 404:
                return None
        except requests.RequestException:
            pass
        time.sleep(1 + i * i)
    return None


# ---------- 1. artworks ----------
bulk = requests.get('https://api.scryfall.com/bulk-data', headers=UA, timeout=60).json()
entry = next(b for b in bulk['data'] if b['type'] == 'unique_artwork')
key = next(k for k, v in entry.items() if 'download' in k and isinstance(v, str) and v.startswith('http'))
raw = get(entry[key])
if raw[:2] == b'\x1f\x8b':
    raw = gzip.decompress(raw)
text = raw.decode('utf8').strip()
cards = json.loads(text) if text.startswith('[') else [json.loads(l) for l in text.split('\n') if l.strip()]
faces = []
for c in cards:
    if c.get('digital') or c.get('layout') in SKIP_LAYOUTS or c.get('set_type') in ('token', 'memorabilia'):
        continue
    s = c['set'].upper()
    if c.get('image_uris', {}).get('small'):
        faces.append((c['name'], s, c['collector_number'], c['image_uris']['small']))
    else:
        for f in c.get('card_faces') or []:
            if f.get('image_uris', {}).get('small'):
                faces.append((f['name'], s, c['collector_number'], f['image_uris']['small']))
    if LIMIT and len(faces) >= LIMIT:
        break
print(f'{len(faces)} card faces', flush=True)

# ---------- 2. images (cached) ----------
os.makedirs(IMG_CACHE, exist_ok=True)
img_key = lambda url: hashlib.sha1(url.split('?')[0].encode()).hexdigest()


def fetch(face):
    p = f'{IMG_CACHE}/{img_key(face[3])}.jpg'
    if not os.path.exists(p):
        b = get(face[3])
        if not b:
            return False
        with open(p, 'wb') as f:
            f.write(b)
    return True


t0 = time.time()
with ThreadPoolExecutor(12) as ex:
    ok = list(ex.map(fetch, faces))
faces = [f for f, k in zip(faces, ok) if k]
print(f'images ready: {len(faces)} in {time.time() - t0:.0f}s', flush=True)
json.dump([[n, s_, num, f'{IMG_CACHE}/{img_key(u)}.jpg'] for n, s_, num, u in faces], open('.emb-cache/faces.json', 'w'))


def load_card(face):
    return Image.open(f'{IMG_CACHE}/{img_key(face[3])}.jpg').convert('RGB')


def art_input(card):
    """card: PIL image of the whole card -> float32 CHW 0..1, same recipe as the app."""
    card = card.resize((REF_W, REF_H), Image.BILINEAR)
    x, y, w, h = ART
    box = (x * REF_W, y * REF_H, (x + w) * REF_W, (y + h) * REF_H)
    a = card.resize((IN_W, IN_H), Image.BILINEAR, box=box)
    return np.asarray(a, dtype=np.float32).transpose(2, 0, 1) / 255.0


# ---------- 3. model + raw features (cached by image) ----------
class Wrapped(torch.nn.Module):
    def __init__(self, net, mean, proj):
        super().__init__()
        self.net = net
        self.register_buffer('m', torch.tensor([0.485, 0.456, 0.406]).view(1, 3, 1, 1))
        self.register_buffer('s', torch.tensor([0.229, 0.224, 0.225]).view(1, 3, 1, 1))
        self.register_buffer('mean', mean)
        self.register_buffer('proj', proj)

    def raw(self, x):
        return self.net((x - self.m) / self.s)

    def forward(self, x):
        f = self.raw(x)
        f = f / f.norm(dim=1, keepdim=True)
        e = (f - self.mean) @ self.proj
        return e / e.norm(dim=1, keepdim=True)


class Trained(torch.nn.Module):
    """Same layout as train.py's Net: network + 256-number head, output already normalized."""
    def __init__(self, model_name):
        super().__init__()
        self.net = timm.create_model(model_name, pretrained=False, num_classes=0)
        with torch.no_grad():  # feature count after the final layers (not always num_features)
            feat = self.net.eval()(torch.zeros(1, 3, 64, 64)).shape[1]
        self.head = torch.nn.Linear(feat, 256)
        self.register_buffer('m', torch.tensor([0.485, 0.456, 0.406]).view(1, 3, 1, 1))
        self.register_buffer('s', torch.tensor([0.229, 0.224, 0.225]).view(1, 3, 1, 1))

    def raw(self, x):
        return self.forward(x)

    def forward(self, x):
        return torch.nn.functional.normalize(self.head(self.net((x - self.m) / self.s)), dim=1)


if WEIGHTS:
    ck = torch.load(WEIGHTS, weights_only=False)
    MODEL = ck['model']
    probe = Trained(MODEL)
    probe.load_state_dict(ck['model_state'])
    probe.eval()
    print(f'using trained weights {WEIGHTS} ({ck.get("state")})', flush=True)
else:
    net = timm.create_model(MODEL, pretrained=True, num_classes=0).eval()
    probe = Wrapped(net, torch.zeros(1), torch.zeros(1))
cache = dict(np.load(FEAT_CACHE)) if os.path.exists(FEAT_CACHE) else {}
keys = [img_key(f[3]) for f in faces]
todo = [i for i, k in enumerate(keys) if k not in cache]
print(f'{len(faces) - len(todo)} features cached, {len(todo)} to compute', flush=True)
t0 = time.time()
with torch.inference_mode():
    for b in range(0, len(todo), 64):
        idx = todo[b:b + 64]
        x = torch.from_numpy(np.stack([art_input(load_card(faces[i])) for i in idx]))
        f = probe.raw(x).numpy().astype(np.float16)
        for i, v in zip(idx, f):
            cache[keys[i]] = v
        if b % 6400 == 0:
            print(f'  {b + len(idx)}/{len(todo)} {time.time() - t0:.0f}s', flush=True)
os.makedirs(os.path.dirname(FEAT_CACHE), exist_ok=True)
np.savez(FEAT_CACHE, **{k: cache[k] for k in keys})
feats = np.stack([cache[k] for k in keys]).astype(np.float32)
feats /= np.linalg.norm(feats, axis=1, keepdims=True)
print(f'features {feats.shape} in {time.time() - t0:.0f}s', flush=True)

# ---------- 4. PCA baked into the model (not needed for the trained network) ----------
mean = feats.mean(0)
u, s, vt = np.linalg.svd(feats[np.random.RandomState(0).choice(len(feats), min(20000, len(feats)), replace=False)] - mean, full_matrices=False)
proj = vt[:DIMS].T.astype(np.float32)
if WEIGHTS:
    mean = np.zeros_like(mean)
    proj = np.eye(feats.shape[1], dtype=np.float32)
emb = (feats - mean) @ proj
emb /= np.linalg.norm(emb, axis=1, keepdims=True)
q = np.clip(np.round(emb * 127), -127, 127).astype(np.int8)

os.makedirs(TEST, exist_ok=True)
os.makedirs(OUT, exist_ok=True)
model = probe if WEIGHTS else Wrapped(net, torch.from_numpy(mean).view(1, -1), torch.from_numpy(proj)).eval()
torch.onnx.export(model, torch.zeros(1, 3, IN_H, IN_W), f'{OUT}/model.onnx', input_names=['image'], output_names=['embedding'],
                  opset_version=17, dynamo=False, dynamic_axes={'image': {0: 'n'}, 'embedding': {0: 'n'}})
q.tofile(f'{OUT}/emb.bin')
with open(f'{OUT}/cards.json', 'w') as f:
    json.dump([[n, s, num] for n, s, num, _ in faces], f, separators=(',', ':'))
try:
    if os.environ.get('EMB_PUBLISH'):
        raise RuntimeError('skipped when publishing (the int8 version loses too much accuracy)')
    from onnxruntime.quantization import quantize_dynamic, QuantType
    quantize_dynamic(f'{OUT}/model.onnx', f'{OUT}/model.int8.onnx', weight_type=QuantType.QUInt8)
except Exception as e:
    print('int8 quantize failed:', e)
sizes = {n: os.path.getsize(f'{OUT}/{n}') for n in os.listdir(OUT) if os.path.isfile(f'{OUT}/{n}')}
# Confidence limits for the app (distance = (1 - similarity) x 100). Trained network: from AJ's logged
# pictures, right matches 17 to 65, and below 55 only 1 wrong in 96 (and that label was likely wrong itself).
limits = {'max': 55, 'lead': 2, 'farMax': 60, 'farLead': 6, 'sure': 50} if WEIGHTS else {'max': 40, 'lead': 3, 'farMax': 50, 'farLead': 8, 'sure': 36}
meta = {'model': MODEL + (' trained' if WEIGHTS else ''), 'limits': limits, 'built': time.strftime('%Y%m%d%H%M'), 'dims': DIMS, 'input': [IN_H, IN_W], 'count': len(faces), 'sizes': sizes}
json.dump(meta, open(f'{OUT}/meta.json', 'w'))
summary(f'### AI art recognizer\n\n{MODEL}{" (trained)" if WEIGHTS else ""}, {DIMS} numbers, {len(faces)} artworks. Files: ' + ', '.join(f'{n} {v / 1e6:.1f} MB' for n, v in sizes.items()))

# ---------- 5. self-check on camera-like copies ----------
rng = random.Random(7)


def camera_copy(card):
    W, H = 292, 408
    img = card.resize((W, H), Image.BICUBIC)
    bg = Image.new('RGB', (int(W * 1.4), int(H * 1.4)), tuple(rng.randint(10, 120) for _ in range(3)))
    ox, oy = (bg.width - W) // 2, (bg.height - H) // 2
    bg.paste(img, (ox, oy))
    # tilt: random perspective of the card corners
    j = lambda: rng.uniform(-0.04, 0.04)
    quad = [(ox + W * j(), oy + H * j()), (ox + W * j(), oy + H + H * j()), (ox + W + W * j(), oy + H + H * j()), (ox + W + W * j(), oy + H * j())]
    flat = [c for p in quad for c in p]
    img = bg.transform((W, H), Image.QUAD, flat, Image.BICUBIC)
    # outline found a little off: scale and shift
    s = rng.uniform(0.94, 1.06)
    dx, dy = rng.uniform(-0.03, 0.03) * W, rng.uniform(-0.03, 0.03) * H
    cw, ch = W * s, H * s
    img = img.transform((W, H), Image.EXTENT, ((W - cw) / 2 + dx, (H - ch) / 2 + dy, (W + cw) / 2 + dx, (H + ch) / 2 + dy), Image.BICUBIC)
    img = img.filter(ImageFilter.GaussianBlur(rng.uniform(0, 1.6)))
    img = ImageEnhance.Brightness(img).enhance(rng.uniform(0.65, 1.3))
    img = ImageEnhance.Contrast(img).enhance(rng.uniform(0.7, 1.2))
    a = np.asarray(img, dtype=np.float32) * np.array([rng.uniform(0.85, 1.15) for _ in range(3)], dtype=np.float32)
    img = Image.fromarray(np.clip(a, 0, 255).astype(np.uint8))
    if rng.random() < 0.5:  # glare
        g = Image.new('L', (W, H), 0)
        cx, cy, r = rng.uniform(0, W), rng.uniform(0, H * 0.6), rng.uniform(20, 70)
        ImageDraw.Draw(g).ellipse((cx - r, cy - r * 0.6, cx + r, cy + r * 0.6), fill=int(rng.uniform(90, 180)))
        g = g.filter(ImageFilter.GaussianBlur(r / 3))
        img = Image.composite(Image.new('RGB', (W, H), (255, 255, 255)), img, g)
    buf = io.BytesIO()
    img.save(buf, 'JPEG', quality=rng.randint(40, 80))
    return Image.open(buf).convert('RGB').resize((REF_W, REF_H), Image.BILINEAR)


sys.path.insert(0, os.path.dirname(__file__))
from augment import phone_photo
camera_copy = lambda card: phone_photo(card, rng)
sample = rng.sample(range(len(faces)), min(500, len(faces)))
truth = []
xs = []
for n, i in enumerate(sample):
    cc = camera_copy(load_card(faces[i]))
    cc.save(f'{TEST}/{n:03d}.jpg', quality=92)
    truth.append({'file': f'{n:03d}.jpg', 'index': i, 'name': faces[i][0], 'set': faces[i][1], 'number': faces[i][2]})
    xs.append(art_input(cc))
json.dump(truth, open(f'{TEST}/truth.json', 'w'))


def score(qe, label):
    sims = qe @ (q.astype(np.float32) / 127).T
    top = np.argsort(-sims, axis=1)[:, :5]
    names = [f[0] for f in faces]
    t1 = np.mean([top[k, 0] == i for k, i in enumerate(sample)])
    t5 = np.mean([i in top[k] for k, i in enumerate(sample)])
    n1 = np.mean([names[top[k, 0]] == names[i] for k, i in enumerate(sample)])
    summary(f'- {label}: right artwork first {t1:.0%}, in top 5 {t5:.0%}, right card name first {n1:.0%}')


import onnxruntime as ort
X = np.stack(xs)
for fname in ['model.onnx', 'model.int8.onnx']:
    if not os.path.exists(f'{OUT}/{fname}'):
        continue
    sess = ort.InferenceSession(f'{OUT}/{fname}', providers=['CPUExecutionProvider'])
    t0 = time.time()
    qe = np.concatenate([sess.run(None, {'image': X[b:b + 50]})[0] for b in range(0, len(X), 50)])
    ms = (time.time() - t0) / len(X) * 1000
    score(qe, f'{fname} ({ms:.0f} ms/card on GitHub CPU)')

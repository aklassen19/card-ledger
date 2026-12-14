"""
Teaches the card recognizer what AJ's phone photos look like (runs on GitHub, see .github/workflows/train.yml).

Every Scryfall artwork is its own class. Each step shows the model camera-like copies (augment.py) of a batch of
cards' art boxes, and trains it so copies of the same artwork land close together and far from every other
artwork (normalized softmax with a margin, "CosFace"). Starts from the ready-made MobileNetV3 and keeps going from
its last checkpoint in .emb-cache, so training can be spread over several runs.

Writes .emb-cache/finetuned.pt (the network + 256-number head), which build.py uses when EMB_WEIGHTS points at it.
"""
import json, math, os, random, sys, time
import numpy as np
import torch
import torch.nn.functional as F
import timm
from PIL import Image

sys.path.insert(0, os.path.dirname(__file__))
from augment import phone_photo, REF_W, REF_H

MODEL = os.environ.get('EMB_MODEL', 'mobilenetv3_large_100.ra_in1k')
MINUTES = float(os.environ.get('TRAIN_MINUTES', '240'))
LIMIT = int(os.environ.get('EMB_LIMIT') or 0) or None
DIMS = 256
IN_W, IN_H = 224, 168
ART = (0.08, 0.11, 0.84, 0.45)
CKPT = '.emb-cache/train-ckpt.pt'
OUT = '.emb-cache/finetuned.pt'
torch.set_num_threads(os.cpu_count() or 4)

faces = json.load(open('.emb-cache/faces.json'))  # written by build.py: [name, set, number, image file]
if LIMIT:
    faces = faces[:LIMIT]
N = len(faces)
print(f'{N} artworks', flush=True)


def art_input(card):
    card = card.resize((REF_W, REF_H), Image.BILINEAR)
    x, y, w, h = ART
    a = card.resize((IN_W, IN_H), Image.BILINEAR, box=(x * REF_W, y * REF_H, (x + w) * REF_W, (y + h) * REF_H))
    return np.asarray(a, dtype=np.float32).transpose(2, 0, 1) / 255.0


class Data(torch.utils.data.Dataset):
    def __len__(self):
        return N

    def __getitem__(self, i):
        rng = random.Random()
        card = Image.open(faces[i][3]).convert('RGB')
        return torch.from_numpy(art_input(phone_photo(card, rng))), i


class Net(torch.nn.Module):
    def __init__(self):
        super().__init__()
        self.net = timm.create_model(MODEL, pretrained=True, num_classes=0)
        with torch.no_grad():  # feature count after the final layers (not always num_features)
            feat = self.net.eval()(torch.zeros(1, 3, 64, 64)).shape[1]
        self.head = torch.nn.Linear(feat, DIMS)
        self.register_buffer('m', torch.tensor([0.485, 0.456, 0.406]).view(1, 3, 1, 1))
        self.register_buffer('s', torch.tensor([0.229, 0.224, 0.225]).view(1, 3, 1, 1))

    def forward(self, x):
        return F.normalize(self.head(self.net((x - self.m) / self.s)), dim=1)


model = Net()
# The first layers see edges and colours and are fine as they are; leaving them alone makes training faster.
for blk in list(model.net.blocks)[:3]:
    for p in blk.parameters():
        p.requires_grad = False
for p in model.net.conv_stem.parameters():
    p.requires_grad = False
classes = torch.nn.Parameter(F.normalize(torch.randn(N, DIMS), dim=1))
opt = torch.optim.AdamW([
    {'params': [p for p in model.net.parameters() if p.requires_grad], 'lr': 3e-4},
    {'params': model.head.parameters(), 'lr': 1e-3},
    {'params': [classes], 'lr': 3e-3, 'weight_decay': 0},
], weight_decay=1e-4)
state = {'epoch': 0, 'step': 0}
if os.path.exists(CKPT):
    ck = torch.load(CKPT, weights_only=False)
    if ck.get('n') == N and ck.get('model') == MODEL:
        model.load_state_dict(ck['model_state'])
        classes.data = ck['classes']
        opt.load_state_dict(ck['opt'])
        state = ck['state']
        print(f"resumed from epoch {state['epoch']}, step {state['step']}", flush=True)

# Before training: use the ready-made features to start each class at its clean image's position.
if state['step'] == 0:
    model.eval()
    with torch.inference_mode():
        for b in range(0, N, 256):
            x = torch.from_numpy(np.stack([art_input(Image.open(f[3]).convert('RGB')) for f in faces[b:b + 256]]))
            classes.data[b:b + len(x)] = model(x)
    print('classes initialised', flush=True)

loader = torch.utils.data.DataLoader(Data(), batch_size=96, shuffle=True, num_workers=3, drop_last=True, persistent_workers=True)
S, M = 30.0, 0.25
t0 = time.time()
done = False
while not done:
    model.train()
    seen = 0
    for x, y in loader:
        emb = model(x)
        logits = emb @ F.normalize(classes, dim=1).T
        logits = S * (logits - M * F.one_hot(y, N))
        loss = F.cross_entropy(logits, y)
        opt.zero_grad()
        loss.backward()
        opt.step()
        state['step'] += 1
        seen += len(x)
        if state['step'] % 50 == 0:
            el = time.time() - t0
            acc = (logits.argmax(1) == y).float().mean().item()
            print(f"epoch {state['epoch']} step {state['step']} loss {loss.item():.2f} batch-acc {acc:.0%} {seen / max(el, 1):.0f} img/s {el / 60:.0f} min", flush=True)
        if (time.time() - t0) / 60 > MINUTES:
            done = True
            break
    if not done:
        state['epoch'] += 1
        for g in opt.param_groups:  # simple decay per full pass
            g['lr'] *= 0.7
    torch.save({'model_state': model.state_dict(), 'classes': classes.data, 'opt': opt.state_dict(), 'state': state, 'n': N, 'model': MODEL}, CKPT)
    print(f"checkpoint at epoch {state['epoch']} step {state['step']}", flush=True)

torch.save({'model_state': model.state_dict(), 'model': MODEL, 'dims': DIMS, 'input': [IN_H, IN_W], 'state': state}, OUT)
print('saved', OUT, flush=True)

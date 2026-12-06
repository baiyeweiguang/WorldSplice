"""Mask2Former ADE20K 语义分割（可被 run.py 调用）。"""
import json
import os
import time

import numpy as np
import torch
from PIL import Image
from transformers import AutoImageProcessor, Mask2FormerForUniversalSegmentation

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXP = os.environ.get("EXP_DIR", os.path.join(ROOT, "outputs", "test"))
RAW = os.path.join(EXP, "raw", "semantic")
MODEL = os.environ.get("M2F_MODEL", "facebook/mask2former-swin-small-ade-semantic")
os.makedirs(RAW, exist_ok=True)

g = np.load(os.path.join(EXP, "geometry.npz"))
imgs = g["processed_images"]
N, H, W, _ = imgs.shape
print(f"[M2F] {N} 帧 {H}x{W}")

torch.cuda.synchronize(); t0 = time.time()
proc = AutoImageProcessor.from_pretrained(MODEL)
model = Mask2FormerForUniversalSegmentation.from_pretrained(MODEL).to("cuda").eval()
torch.cuda.synchronize(); load_s = time.time() - t0

torch.cuda.reset_peak_memory_stats()
torch.cuda.synchronize(); t1 = time.time()
maps = np.zeros((N, H, W), dtype=np.uint16)
with torch.inference_mode():
    for i in range(N):
        inputs = proc(images=Image.fromarray(imgs[i]), return_tensors="pt").to("cuda")
        out = model(**inputs)
        maps[i] = proc.post_process_semantic_segmentation(out, target_sizes=[(H, W)])[0].cpu().numpy().astype(np.uint16)
torch.cuda.synchronize(); infer_s = time.time() - t1
peak_alloc = torch.cuda.max_memory_allocated() / 1e9
peak_res = torch.cuda.max_memory_reserved() / 1e9

np.save(os.path.join(EXP, "semantic.npy"), maps)
id2label = {int(k): v for k, v in model.config.id2label.items()}
json.dump({str(k): v for k, v in sorted(id2label.items())}, open(os.path.join(EXP, "labels.json"), "w"), indent=2)
json.dump({
    "model": MODEL, "dataset": "ADE20K (150 classes)", "num_frames": N,
    "resolution": [H, W], "load_seconds": round(load_s, 2),
    "inference_seconds": round(infer_s, 2), "per_frame_seconds": round(infer_s / N, 3),
    "peak_alloc_gb": round(peak_alloc, 2), "peak_reserved_gb": round(peak_res, 2),
    "id2label": {str(k): v for k, v in sorted(id2label.items())},
}, open(os.path.join(RAW, "semantic_meta.json"), "w"), indent=2)

palette = np.array([[0, 0, 0], [120, 120, 120], [180, 120, 120], [6, 230, 230], [80, 50, 50],
                    [4, 200, 3], [120, 120, 80], [140, 140, 140], [204, 5, 255], [230, 230, 230],
                    [4, 250, 7], [224, 5, 255], [235, 255, 7], [150, 5, 61], [120, 120, 70],
                    [8, 255, 51], [255, 6, 82], [143, 255, 140], [204, 255, 4], [255, 51, 7]], dtype=np.uint8)
for i in range(N):
    ov = (0.55 * imgs[i] + 0.45 * palette[maps[i] % len(palette)]).astype(np.uint8)
    Image.fromarray(ov).save(os.path.join(RAW, f"overlay_{i:03d}.png"))
print(f"[M2F] done {infer_s:.1f}s | peak {peak_alloc:.2f} GB")

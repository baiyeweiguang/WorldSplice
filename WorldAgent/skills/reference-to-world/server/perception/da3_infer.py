"""DA3 联合多视图推理（可被 run.py 调用）。

环境变量:
  EXP_DIR   输出目录（默认 <root>/outputs/test）
  KF_DIR    关键帧目录（默认 <root>/data/keyframes）
  DA3_MODEL 模型 id（默认 depth-anything/DA3-BASE）
  PROCESS_RES 处理分辨率（默认 504）
"""
import json
import os
import time

import numpy as np
import torch

from depth_anything_3.api import DepthAnything3

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXP = os.environ.get("EXP_DIR", os.path.join(ROOT, "outputs", "test"))
KF = os.environ.get("KF_DIR", os.path.join(ROOT, "data", "keyframes"))
MODEL = os.environ.get("DA3_MODEL", "depth-anything/DA3-BASE")
RES = int(os.environ.get("PROCESS_RES", "504"))
RAW = os.path.join(EXP, "raw", "da3")
os.makedirs(RAW, exist_ok=True)

meta = json.load(open(os.path.join(KF, "timestamps.json")))
paths = [os.path.join(KF, m["file"]) for m in meta]
print(f"[DA3] {len(paths)} 帧, res={RES}, model={MODEL}")

torch.cuda.synchronize()
t0 = time.time()
model = DepthAnything3.from_pretrained(MODEL).to("cuda").eval()
torch.cuda.synchronize()
load_s = time.time() - t0

torch.cuda.reset_peak_memory_stats()
torch.cuda.synchronize()
t1 = time.time()
with torch.inference_mode():
    pred = model.inference(
        image=paths, process_res=RES, process_res_method="upper_bound_resize",
        ref_view_strategy="middle", export_dir=RAW, export_format="mini_npz-glb",
    )
torch.cuda.synchronize()
infer_s = time.time() - t1
peak_alloc = torch.cuda.max_memory_allocated() / 1e9
peak_res = torch.cuda.max_memory_reserved() / 1e9

depth = np.asarray(pred.depth)
conf = np.asarray(pred.conf) if pred.conf is not None else np.ones_like(depth, dtype=np.float32)
K = np.asarray(pred.intrinsics)
E = np.asarray(pred.extrinsics)
imgs = np.asarray(pred.processed_images)

np.savez_compressed(
    os.path.join(EXP, "geometry.npz"),
    depth=depth.astype(np.float32), conf=conf.astype(np.float32),
    intrinsics=K.astype(np.float64), extrinsics=E.astype(np.float64),
    processed_images=imgs.astype(np.uint8),
    keyframe_indices=np.array([m["keyframe"] for m in meta]),
    source_frames=np.array([m["source_frame"] for m in meta]),
    timestamps=np.array([m["timestamp"] for m in meta], dtype=np.float64),
)
json.dump({
    "model": MODEL, "num_frames": len(paths), "process_res": RES,
    "processed_size": [int(depth.shape[1]), int(depth.shape[2])],
    "load_seconds": round(load_s, 2), "inference_seconds": round(infer_s, 2),
    "peak_alloc_gb": round(peak_alloc, 2), "peak_reserved_gb": round(peak_res, 2),
    "depth_range": [float(depth.min()), float(depth.max())],
    "extrinsics_convention": "OpenCV world-to-camera (3x4)",
    "scale": "relative (not metric)",
}, open(os.path.join(RAW, "da3_meta.json"), "w"), indent=2)
print(f"[DA3] done {infer_s:.1f}s | peak {peak_alloc:.2f}/{peak_res:.2f} GB | {depth.shape}")

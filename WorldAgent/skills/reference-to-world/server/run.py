#!/usr/bin/env python3
"""MAVE 静态世界观测：一条命令完成 Video → 语义点云 + 结构几何。

用法:
  CUDA_VISIBLE_DEVICES=0 python run.py --video data/test.mp4 --output outputs/test \
      --keyframes 32 --process-res 504

可复用中间结果：geometry.npz / semantic.npy / structures.json 已存在时默认跳过对应模型。
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time

ROOT = os.path.dirname(os.path.abspath(__file__))
PY = os.environ.get("MAVE_PYTHON", sys.executable)


def extract_keyframes(video: str, out_dir: str, n: int) -> list[dict]:
    import cv2

    os.makedirs(out_dir, exist_ok=True)
    if os.path.splitext(video)[1].lower() in (".jpeg", ".jpg", ".png", ".webp"):
        image = cv2.imread(video, cv2.IMREAD_COLOR)
        if image is None or not cv2.imwrite(os.path.join(out_dir, "kf_000.png"), image):
            raise ValueError("Cannot decode reference image")
        frames = [{"keyframe": 0, "source_frame": 0, "timestamp": 0.0, "file": "kf_000.png"}]
        with open(os.path.join(out_dir, "timestamps.json"), "w") as dest:
            json.dump(frames, dest)
        return frames

    cap = cv2.VideoCapture(video)
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    fps = float(cap.get(cv2.CAP_PROP_FPS) or 30.0)
    if total <= 0:
        raise SystemExit(f"无法读取视频: {video}")
    n = min(n, total)
    idx = [0] if n == 1 else [round(i * (total - 1) / (n - 1)) for i in range(n)]
    meta = []
    for k, fi in enumerate(idx):
        cap.set(cv2.CAP_PROP_POS_FRAMES, fi)
        ok, frame = cap.read()
        if not ok:
            raise SystemExit(f"读取第 {fi} 帧失败")
        name = f"kf_{k:03d}.png"
        cv2.imwrite(os.path.join(out_dir, name), frame)
        meta.append({"keyframe": k, "source_frame": int(fi), "timestamp": round(fi / fps, 4), "file": name})
    cap.release()
    json.dump(meta, open(os.path.join(out_dir, "timestamps.json"), "w"), indent=2)
    print(f"[keyframes] {n} 帧 / 共 {total} 帧 @ {fps:.2f} fps → {out_dir}")
    return meta


def run_step(name: str, cmd: list[str], env: dict) -> dict:
    t = time.time()
    r = subprocess.run(cmd, env=env, capture_output=True, text=True)
    dt = time.time() - t
    if r.returncode != 0:
        print(r.stdout[-3000:])
        print(r.stderr[-3000:], file=sys.stderr)
        raise SystemExit(f"[{name}] 失败 (exit {r.returncode})")
    print(f"[{name}] {dt:.1f}s")
    return {"seconds": round(dt, 2), "stdout_tail": r.stdout.strip().splitlines()[-3:]}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--video", default=os.path.join(ROOT, "data", "test.mp4"))
    ap.add_argument("--output", default=os.path.join(ROOT, "outputs", "test"))
    ap.add_argument("--keyframes", type=int, default=32)
    ap.add_argument("--process-res", type=int, default=504)
    ap.add_argument("--da3-model", default="depth-anything/DA3-BASE")
    ap.add_argument("--force", action="store_true", help="忽略缓存，全部重跑")
    ap.add_argument("--keyframes-dir", default=None,
                    help="关键帧输出目录（默认 <root>/data/keyframes；MCP 下按 observation 隔离）")
    args = ap.parse_args()

    exp = os.path.abspath(args.output)
    os.makedirs(exp, exist_ok=True)
    kf_dir = os.path.abspath(args.keyframes_dir) if args.keyframes_dir else os.path.join(ROOT, "data", "keyframes")

    env = dict(os.environ)
    env.update({"EXP_DIR": exp, "KF_DIR": kf_dir, "PROCESS_RES": str(args.process_res),
                "DA3_MODEL": args.da3_model, "MAVE_PYTHON": PY})
    env.setdefault("HF_HOME", os.path.join(ROOT, "models"))
    env.setdefault("HF_HUB_OFFLINE", "1")
    env.setdefault("TRANSFORMERS_OFFLINE", "1")
    env.setdefault("TMPDIR", os.path.join(ROOT, "tmp"))

    report = {"started_at": time.strftime("%Y-%m-%d %H:%M:%S"), "steps": {}}

    if args.force or not os.path.exists(os.path.join(kf_dir, "timestamps.json")):
        extract_keyframes(args.video, kf_dir, args.keyframes)

    geo_npz = os.path.join(exp, "geometry.npz")
    sem_npy = os.path.join(exp, "semantic.npy")
    struct_json = os.path.join(exp, "structures.json")

    if args.force or not os.path.exists(geo_npz):
        report["steps"]["da3"] = run_step(
            "da3", [PY, os.path.join(ROOT, "perception", "da3_infer.py")], env)
    else:
        print("[da3] 复用已有 geometry.npz")

    if args.force or not os.path.exists(sem_npy):
        report["steps"]["semantic"] = run_step(
            "semantic", [PY, os.path.join(ROOT, "perception", "semantic_infer.py")], env)
    else:
        print("[semantic] 复用已有 semantic.npy")

    if args.force or not os.path.exists(struct_json):
        report["steps"]["geometry"] = run_step(
            "geometry", [PY, os.path.join(ROOT, "geometry.py")], env)
        report["steps"]["visualize"] = run_step(
            "visualize", [PY, os.path.join(ROOT, "visualize.py")], env)
    else:
        print("[geometry] 复用已有 structures.json")

    # 汇总 report.json
    def load(p):
        try:
            return json.load(open(p))
        except Exception:
            return {}

    da3m = load(os.path.join(exp, "raw", "da3", "da3_meta.json"))
    m2fm = load(os.path.join(exp, "raw", "semantic", "semantic_meta.json"))
    tr = load(os.path.join(exp, "transforms.json"))
    st = load(os.path.join(exp, "structures.json"))
    val = load(os.path.join(exp, "raw", "da3", "validation.json"))
    dval = load(os.path.join(exp, "raw", "da3", "depth_validation.json"))

    sizes = {}
    for f in ["geometry.npz", "semantic.npy", "static_cloud.ply", "semantic_cloud.npz",
              "cameras.json", "structures.json", "transforms.json"]:
        p = os.path.join(exp, f)
        if os.path.exists(p):
            sizes[f] = round(os.path.getsize(p) / 1e6, 2)

    report.update({
        "models": {"da3": da3m.get("model"), "mask2former": m2fm.get("model")},
        "frames": da3m.get("num_frames"),
        "resolution": da3m.get("processed_size"),
        "da3": da3m, "mask2former": m2fm,
        "alignment": tr.get("gravity_alignment"),
        "scale_type": tr.get("scale_type"),
        "points": {"before": tr.get("points_before"), "after": tr.get("points_after")},
        "structures": {"count": st.get("count"), "categories": st.get("categories")},
        "validation_gt": {"trajectory": val, "depth": dval},
        "output_sizes_mb": sizes,
        "finished_at": time.strftime("%Y-%m-%d %H:%M:%S"),
    })
    json.dump(report, open(os.path.join(exp, "report.json"), "w"), indent=2)
    print("report →", os.path.join(exp, "report.json"))


if __name__ == "__main__":
    main()

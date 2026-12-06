"""可视化（终版）：RGB/Depth/Semantic、点云正交三视图、结构+相机联合图。"""
from __future__ import annotations

import json
import os

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from matplotlib.patches import Patch

ROOT = os.path.dirname(os.path.abspath(__file__))
EXP = os.environ.get("EXP_DIR", os.path.join(ROOT, "outputs", "test"))
VIS = os.path.join(EXP, "visualization")
os.makedirs(VIS, exist_ok=True)

g = np.load(os.path.join(EXP, "geometry.npz"))
depth, imgs = g["depth"], g["processed_images"]
sem = np.load(os.path.join(EXP, "semantic.npy"))
cloud = np.load(os.path.join(EXP, "semantic_cloud.npz"))
P, C = cloud["points"], cloud["colors"]
cams = json.load(open(os.path.join(EXP, "cameras.json")))["cameras"]
struct = json.load(open(os.path.join(EXP, "structures.json")))["planes"]


def depth_color(d):
    v = np.clip((d - np.percentile(d[d > 0], 2)) / (np.percentile(d, 98) - np.percentile(d[d > 0], 2) + 1e-9), 0, 1)
    return (plt.cm.turbo(v)[..., :3] * 255).astype(np.uint8)


idx = np.linspace(0, len(imgs) - 1, 4).astype(int)
fig, axes = plt.subplots(2, 4, figsize=(16, 7), dpi=110)
for col, i in enumerate(idx):
    axes[0, col].imshow(imgs[i]); axes[0, col].set_title(f"RGB kf{i}"); axes[0, col].axis("off")
    axes[1, col].imshow(depth_color(depth[i])); axes[1, col].set_title(f"DA3 depth kf{i}"); axes[1, col].axis("off")
plt.tight_layout(); plt.savefig(os.path.join(VIS, "rgb_depth.jpg"), bbox_inches="tight"); plt.close()

fig, axes = plt.subplots(2, 4, figsize=(16, 7), dpi=110)
for col, i in enumerate(idx):
    axes[0, col].imshow(imgs[i]); axes[0, col].set_title(f"RGB kf{i}"); axes[0, col].axis("off")
    axes[1, col].imshow(sem[i], cmap="tab20", vmin=0, vmax=150); axes[1, col].set_title("ADE20K label"); axes[1, col].axis("off")
plt.tight_layout(); plt.savefig(os.path.join(VIS, "semantic.jpg"), bbox_inches="tight"); plt.close()

rng = np.random.default_rng(0)
sel = rng.choice(len(P), size=min(150000, len(P)), replace=False)
p, c = P[sel], C[sel].astype(np.float32) / 255.0


def ortho(fname, ix, iy, xlabel, ylabel, title):
    fig, ax = plt.subplots(figsize=(8.5, 8.5), dpi=110)
    ax.scatter(p[:, ix], p[:, iy], c=c, s=0.5, marker=".", linewidths=0, alpha=0.75)
    ax.set_aspect("equal", adjustable="box")
    ax.set_xlabel(xlabel); ax.set_ylabel(ylabel); ax.set_title(title)
    ax.grid(True, alpha=0.3); ax.axhline(0, color="k", lw=0.6, alpha=0.5); ax.axvline(0, color="k", lw=0.6, alpha=0.5)
    plt.tight_layout(); plt.savefig(os.path.join(VIS, fname), bbox_inches="tight"); plt.close()


ortho("pointcloud_top.png", 0, 2, "X", "Z", "top view (relative units)")
ortho("pointcloud_front.png", 0, 1, "X", "Y (up)", "front view (relative units)")
ortho("pointcloud_side.png", 2, 1, "Z", "Y (up)", "side view (relative units)")

ext = P.max(0) - P.min(0)
fig = plt.figure(figsize=(10, 9), dpi=110)
ax = fig.add_subplot(111, projection="3d")
ax.scatter(p[:, 0], p[:, 2], p[:, 1], c=c, s=0.4, marker=".", linewidths=0, alpha=0.7)
ax.set_box_aspect((ext[0], ext[2], ext[1]))
ax.set_xlabel("X"); ax.set_ylabel("Z"); ax.set_zlabel("Y (up)")
ax.set_title("static semantic cloud — overview (relative units)")
ax.view_init(elev=24, azim=-60); ax.grid(True, alpha=0.25)
plt.tight_layout(); plt.savefig(os.path.join(VIS, "pointcloud_overview.png"), bbox_inches="tight"); plt.close()

# ---- 结构 + 相机：只画最大的 6 个平面，点云加粗 ----
big = sorted(struct, key=lambda s: -s["inlier_count"])[:6]
sel2 = rng.choice(len(P), size=min(70000, len(P)), replace=False)
fig = plt.figure(figsize=(11, 10), dpi=110)
ax = fig.add_subplot(111, projection="3d")
ax.scatter(P[sel2, 0], P[sel2, 2], P[sel2, 1], c=C[sel2].astype(np.float32) / 255.0,
           s=0.9, marker=".", linewidths=0, alpha=0.65)
colors = plt.cm.Set1(np.linspace(0, 1, max(len(big), 1)))
for k, s in enumerate(big):
    n = np.array(s["normal"]); ctr = np.array(s["center"])
    u = np.cross(n, [0, 0, 1.0])
    if np.linalg.norm(u) < 1e-6:
        u = np.cross(n, [0, 1.0, 0])
    u /= np.linalg.norm(u); v = np.cross(n, u)
    a, b = s["extent"]["u"], s["extent"]["v"]
    corners = []
    for aa in (a[0], a[1]):
        for bb in (b[0], b[1]):
            corners.append(ctr + aa * u + bb * v)
    corners = np.array(corners)
    quad = np.array([corners[0], corners[1], corners[3], corners[2], corners[0]])
    ax.plot(quad[:, 0], quad[:, 2], quad[:, 1], color=colors[k], lw=1.6, label=f"{s['id']} ({s['inlier_count']})")
    ax.plot_trisurf(corners[[0, 1, 3], 0], corners[[0, 1, 3], 2], corners[[0, 1, 3], 1],
                    color=colors[k], alpha=0.18)
    ax.plot_trisurf(corners[[0, 2, 3], 0], corners[[0, 2, 3], 2], corners[[0, 2, 3], 1],
                    color=colors[k], alpha=0.18)

Ccam = np.array([c["camera_center"] for c in cams])
ax.plot(Ccam[:, 0], Ccam[:, 2], Ccam[:, 1], "-o", color="black", ms=2.5, lw=1.4, label="camera path")
ax.set_box_aspect((ext[0], ext[2], ext[1]))
ax.set_xlabel("X"); ax.set_ylabel("Z"); ax.set_zlabel("Y (up)")
ax.set_title("static cloud + main structure planes + camera path (relative units)")
ax.view_init(elev=20, azim=-62)
ax.legend(loc="upper right", fontsize=7)
plt.tight_layout(); plt.savefig(os.path.join(VIS, "structures.png"), bbox_inches="tight"); plt.close()

print("visualization saved →", VIS)

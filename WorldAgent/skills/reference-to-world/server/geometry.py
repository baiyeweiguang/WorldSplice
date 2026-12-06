"""静态语义点云构建、重力对齐与结构平面提取。

输入: outputs/<exp>/geometry.npz (DA3) + semantic.npy (Mask2Former)
输出: static_cloud.ply, semantic_cloud.npz, cameras.json, transforms.json, structures.json
"""
from __future__ import annotations

import json
import os
import time

import numpy as np
import open3d as o3d
from scipy.spatial.transform import Rotation

PERSON_ID = 12          # ADE20K: person
FLOOR_ID = 3            # 运行时用 label 名字再确认
CATEGORY_IDS: dict[str, int] = {}


def _name_to_id(labels: dict[str, str]) -> dict[str, int]:
    return {v: int(k) for k, v in labels.items()}


def backproject(depth, K, E, rgb, sem):
    """单帧反投影 → 世界坐标点（DA3 原始世界系）。"""
    h, w = depth.shape
    u, v = np.meshgrid(np.arange(w), np.arange(h))
    z = depth
    valid = z > 0

    Kinv = np.linalg.inv(K)
    pix = np.stack([u, v, np.ones_like(u)], axis=-1).reshape(-1, 3).astype(np.float64)
    rays = pix @ Kinv.T                      # (N,3) 归一化方向
    pts_c = rays * z.reshape(-1, 1)          # 相机坐标系

    R, t = E[:3, :3], E[:3, 3]
    pts_w = (pts_c - t) @ R               # R^T (X_c - t) 等价于 (X_c^T - t^T) R
    return pts_w.reshape(h, w, 3), valid


def fuse_frames(g, sem, conf_pct=float(os.environ.get("CONF_PCT", "30")), person_ids=(PERSON_ID,)):
    depth, conf = g["depth"], g["conf"]
    K, E = g["intrinsics"], g["extrinsics"]
    imgs = g["processed_images"]
    n = depth.shape[0]

    all_pts, all_rgb, all_sem = [], [], []
    kept_frac = []
    for i in range(n):
        E4 = np.eye(4)
        E4[:3, :4] = E[i]
        pts, valid = backproject(depth[i], K[i], E4, imgs[i], sem[i])
        thr = np.percentile(conf[i], conf_pct)
        mask = valid & (conf[i] > thr)
        for pid in person_ids:
            mask &= (sem[i] != pid)
        sel = np.flatnonzero(mask.reshape(-1))
        all_pts.append(pts.reshape(-1, 3)[sel])
        all_rgb.append(imgs[i].reshape(-1, 3)[sel])
        all_sem.append(sem[i].reshape(-1)[sel])
        kept_frac.append(len(sel) / mask.size)

    pts = np.concatenate(all_pts)
    rgb = np.concatenate(all_rgb)
    sem_all = np.concatenate(all_sem)
    print(f"融合 {n} 帧 → {len(pts):,} 点 | 平均保留 {np.mean(kept_frac)*100:.1f}%")
    return pts, rgb, sem_all


def plane_from_points(P):
    """最小二乘平面 + RANSAC 精化。返回 (normal, d, inliers)"""
    pcd = o3d.geometry.PointCloud()
    pcd.points = o3d.utility.Vector3dVector(P)
    model, inliers = pcd.segment_plane(distance_threshold=0.01, ransac_n=3, num_iterations=1000)
    return np.array(model[:3]), float(model[3]), np.array(inliers)


def extract_structures(pts, sem, id2label, min_points=300, max_planes_per_cat=3, dist=0.01):
    """按语义类别做 RANSAC 平面提取（可多次）。"""
    out = []
    rejected = []
    cats = ["wall", "floor", "ceiling", "table", "desk", "counter", "shelf"]
    name2id = {v: int(k) for k, v in id2label.items()}
    for cat in cats:
        cid = name2id.get(cat)
        if cid is None:
            continue
        P = pts[sem == cid]
        if len(P) < min_points:
            continue
        rest = P.copy()
        for k in range(max_planes_per_cat):
            if len(rest) < min_points:
                break
            pcd = o3d.geometry.PointCloud()
            pcd.points = o3d.utility.Vector3dVector(rest)
            model, inl = pcd.segment_plane(distance_threshold=dist, ransac_n=3, num_iterations=800)
            if len(inl) < min_points:
                break
            a, b, c, d = model
            n = np.array([a, b, c])
            n /= np.linalg.norm(n) + 1e-12
            d = float(d / (np.linalg.norm([a, b, c]) + 1e-12))
            Pi = rest[inl]
            ctr = Pi.mean(0)
            # 平面内两个正交方向，算观测范围
            u = np.cross(n, [0, 0, 1.0])
            if np.linalg.norm(u) < 1e-6:
                u = np.cross(n, [0, 1.0, 0])
            u /= np.linalg.norm(u)
            v = np.cross(n, u)
            a1, a2 = (Pi - ctr) @ u, (Pi - ctr) @ v
            # 方向一致性：墙应近似竖直，桌/地/天花应近似水平
            ny = abs(float(n[1]))
            if cat == "wall" and ny > 0.35:
                rejected.append({"category": cat, "reason": "wall plane is too horizontal", "ny": ny,
                                 "inliers": int(len(inl))})
                rest = np.delete(rest, inl, axis=0)
                continue
            if cat in ("floor", "ceiling", "table", "desk") and ny < 0.8:
                rejected.append({"category": cat, "reason": "surface plane is too vertical", "ny": ny,
                                 "inliers": int(len(inl))})
                rest = np.delete(rest, inl, axis=0)
                continue
            out.append({
                "id": f"{cat}_{k}",
                "category": cat,
                "center": ctr.round(5).tolist(),
                "normal": n.round(5).tolist(),
                "plane": [float(a), float(b), float(c), d],
                "extent": {
                    "u": [float(a1.min()), float(a1.max())],
                    "v": [float(a2.min()), float(a2.max())],
                    "size": [float(a1.max() - a1.min()), float(a2.max() - a2.min())],
                },
                "inlier_count": int(len(inl)),
                "support_ratio": float(len(inl) / len(P)),
            })
            rest = np.delete(rest, inl, axis=0)
    return out, rejected


def gravity_align(pts, sem, floor_id, cam_up_hint):
    """用 floor 点拟合主平面，构造 Y-up 变换。"""
    P = pts[sem == floor_id]
    if len(P) < 500:
        return None, {"status": "failed", "reason": f"floor points only {len(P)}"}
    pcd = o3d.geometry.PointCloud()
    pcd.points = o3d.utility.Vector3dVector(P)
    model, inl = pcd.segment_plane(distance_threshold=0.01, ransac_n=3, num_iterations=1500)
    n = np.array(model[:3], dtype=np.float64)
    n /= np.linalg.norm(n)
    d = model[3] / np.linalg.norm(model[:3])

    if n @ cam_up_hint < 0:
        n, d = -n, -d
    # 旋转：n → +Y
    y = np.array([0.0, 1.0, 0.0])
    axis = np.cross(n, y)
    s = np.linalg.norm(axis)
    if s < 1e-8:
        R = np.eye(3)
    else:
        axis /= s
        ang = np.arctan2(s, float(n @ y))
        R = Rotation.from_rotvec(axis * ang).as_matrix()
    # 平面在旋转后 y 值
    P_rot = (R @ P.T).T
    y0 = np.median(P_rot[:, 1])
    T = np.eye(4)
    T[:3, :3] = R
    T[:3, 3] = [0, -y0, 0]
    return T, {"status": "ok", "floor_plane": [float(x) for x in model], "inliers": int(len(inl)),
               "normal": [float(x) for x in n], "floor_y_after": float(y0)}


def main():
    root = os.path.dirname(os.path.abspath(__file__))
    exp = os.environ.get("EXP_DIR", os.path.join(root, "outputs", "test"))
    t_start = time.time()

    g = np.load(os.path.join(exp, "geometry.npz"))
    sem = np.load(os.path.join(exp, "semantic.npy"))
    labels = json.load(open(os.path.join(exp, "labels.json")))
    name2id = _name_to_id(labels)
    floor_id = name2id.get("floor", 3)

    pts, rgb, sem_all = fuse_frames(g, sem)

    # 体素大小按场景尺度自适应
    extent = np.percentile(np.linalg.norm(pts - pts.mean(0), axis=1), 95)
    voxel = max(0.006, extent * 0.005)
    print(f"场景 95% 半径 {extent:.3f} (relative units) | voxel {voxel:.4f}")

    pcd = o3d.geometry.PointCloud()
    pcd.points = o3d.utility.Vector3dVector(pts)
    pcd.colors = o3d.utility.Vector3dVector(rgb.astype(np.float64) / 255.0)
    from scipy.spatial import cKDTree
    tree_full = cKDTree(pts)

    down = pcd.voxel_down_sample(voxel)
    nn = tree_full.query(np.asarray(down.points), k=1)[1]
    down_labels = sem_all[nn]
    down, ind = down.remove_statistical_outlier(nb_neighbors=30, std_ratio=1.5)
    ind = np.asarray(ind)
    down_pts = np.asarray(down.points)
    down_rgb = (np.asarray(down.colors) * 255).astype(np.uint8)
    down_labels = down_labels[ind]
    print(f"降采样 + 去噪 → {len(down_pts):,} 点")

    # 相机中心（DA3 w2c → C = -R^T t）
    E = g["extrinsics"]
    E4 = np.tile(np.eye(4), (len(E), 1, 1))
    E4[:, :3, :4] = E
    R, t = E4[:, :3, :3], E4[:, :3, 3]
    C = -np.einsum("nji,nj->ni", R, t)

    # 相机上方方向（OpenCV y 向下 → up = -R^T e_y）
    up_hint = -np.einsum("nji,nj->ni", R, np.tile([0.0, 1.0, 0.0], (len(R), 1))).mean(0)
    up_hint /= np.linalg.norm(up_hint)
    T, align_info = gravity_align(down_pts, down_labels, floor_id, up_hint)

    if T is not None:
        P = (down_pts @ T[:3, :3].T) + T[:3, 3]
        C = (C @ T[:3, :3].T) + T[:3, 3]
        # 相机 w2c_new = E_old @ T^{-1}
        Tinv = np.linalg.inv(T)
        E_new = E4 @ Tinv
    else:
        P, E_new = down_pts, E4
        T = np.eye(4)

    structures, rejected = extract_structures(P, down_labels, labels)

    # 保存点云
    cloud = o3d.geometry.PointCloud()
    cloud.points = o3d.utility.Vector3dVector(P)
    cloud.colors = o3d.utility.Vector3dVector(down_rgb.astype(np.float64) / 255.0)
    o3d.io.write_point_cloud(os.path.join(exp, "static_cloud.ply"), cloud)
    np.savez_compressed(os.path.join(exp, "semantic_cloud.npz"),
                        points=P.astype(np.float32), colors=down_rgb,
                        semantic_labels=down_labels.astype(np.uint16))

    # 相机
    cams = []
    for i in range(len(E_new)):
        cams.append({
            "frame": i,
            "timestamp": float(g["timestamps"][i]),
            "K": g["intrinsics"][i].tolist(),
            "world_to_camera": E_new[i].tolist(),
            "camera_center": C[i].round(6).tolist(),
        })
    json.dump({"convention": "OpenCV world-to-camera (4x4)",
               "width": int(g["depth"].shape[2]), "height": int(g["depth"].shape[1]),
               "cameras": cams}, open(os.path.join(exp, "cameras.json"), "w"), indent=2)

    json.dump({
        "scale_type": "relative",
        "units": "relative DA3 units (NOT meters)",
        "world_from_da3": T.tolist(),
        "gravity_alignment": align_info,
        "floor_y_after": 0.0 if T is not None else None,
        "voxel_size": voxel,
        "points_before": int(len(pts)),
        "points_after": int(len(P)),
    }, open(os.path.join(exp, "transforms.json"), "w"), indent=2)

    json.dump({"planes": structures, "count": len(structures),
               "categories": sorted({s['category'] for s in structures}),
               "rejected": rejected,
               "note": "planes consistent with category orientation only; unobserved categories omitted"},
              open(os.path.join(exp, "structures.json"), "w"), indent=2)

    print(f"结构平面 {len(structures)} 个: " +
          ", ".join(f"{s['id']}({s['inlier_count']})" for s in structures))
    print(f"几何处理 {time.time()-t_start:.1f}s")


if __name__ == "__main__":
    main()

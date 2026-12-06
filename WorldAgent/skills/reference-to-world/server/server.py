#!/usr/bin/env python3
"""MAVE Observations MCP Server (FastMCP + Streamable HTTP).

只暴露一个工具 generate_observations：内部调用现有 run.py 跑完整静态观测管线，
产物落在 outputs/mcp/<observation_id>/，并通过同一 ASGI 应用的 /artifacts 提供只读下载。

启动:
  envs/mcp/bin/python server.py --host 127.0.0.1 --port 8100 --gpu 0
"""
from __future__ import annotations

import tempfile
from pathlib import Path
from starlette.responses import JSONResponse
from starlette.requests import Request
import argparse
import asyncio
import hashlib
import json
import os
import re
import shutil
import signal
import socket
import sys
import time
import urllib.parse
import urllib.request
import ipaddress
from datetime import datetime, timezone

from mcp.server.fastmcp import FastMCP
from starlette.staticfiles import StaticFiles
import uvicorn

ROOT = os.path.dirname(os.path.abspath(__file__))
PY_INFER = os.environ.get("MAVE_PYTHON", os.path.join(ROOT, "envs", "da3", "bin", "python"))
RUN_PY = os.path.join(ROOT, os.environ.get("MAVE_RUN_SCRIPT", "run.py"))
PIPELINE_VERSION = "static-da3-base-m2f-2"
UPLOADS = Path(ROOT, "data", "uploads")
OUT_ROOT = os.path.join(ROOT, "outputs", "mcp")

MAX_DOWNLOAD_BYTES = 2 * 1024 * 1024 * 1024
CHUNK = 1 << 20
ID_RE = re.compile(r"^[0-9a-f]{12}$")

ARGS: argparse.Namespace
GPU_LOCK = asyncio.Lock()


def _utc_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


# --------------------------------------------------------------------------- #
# 输入校验与下载
# --------------------------------------------------------------------------- #
def _allowed_roots() -> list[str]:
    roots = [os.path.realpath(os.path.join(ROOT, "data"))]
    for extra in ARGS.allow_input_dir or []:
        roots.append(os.path.realpath(extra))
    return roots


def _resolve_local(video_uri: str) -> str:
    if video_uri.startswith("file://"):
        video_uri = urllib.parse.urlparse(video_uri).path
    path = os.path.realpath(os.path.expanduser(video_uri))
    roots = _allowed_roots()
    if not any(path == r or path.startswith(r + os.sep) for r in roots):
        raise ValueError(
            f"本地视频不在允许目录内。允许: {', '.join(roots)}；"
            f"如需其他目录请用 --allow-input-dir 显式加入。")
    if not os.path.isfile(path):
        raise ValueError(f"视频不存在: {path}")
    if not os.access(path, os.R_OK):
        raise ValueError(f"视频不可读: {path}")
    return path


def _check_url_host(host: str) -> None:
    try:
        infos = socket.getaddrinfo(host, None)
    except socket.gaierror as e:
        raise ValueError(f"无法解析主机 {host}: {e}")
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if info[4][0].startswith("::ffff:"):
            ip = ipaddress.ip_address(info[4][0].split("::ffff:")[-1])
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved:
            if not ARGS.allow_private_urls:
                raise ValueError(
                    f"拒绝访问内网地址 {ip}（SSRF 防护）。"
                    f"确需访问本地服务请加 --allow-private-urls。")


def _download(url: str, dst: str) -> None:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise ValueError(f"只支持 http/https URL，收到: {parsed.scheme}")
    if not parsed.hostname:
        raise ValueError("URL 缺少主机名")
    _check_url_host(parsed.hostname)

    req = urllib.request.Request(url, headers={"User-Agent": "mave-observations-mcp/1.0"})
    total = 0
    with urllib.request.urlopen(req, timeout=ARGS.download_timeout) as resp, open(dst, "wb") as f:
        ctype = resp.headers.get("Content-Type", "")
        while True:
            chunk = resp.read(CHUNK)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_DOWNLOAD_BYTES:
                raise ValueError(f"视频超过下载上限 {MAX_DOWNLOAD_BYTES // (1024**3)} GB")
            f.write(chunk)
    if total == 0:
        raise ValueError("下载到的文件为空")
    if "text/html" in ctype:
        raise ValueError(f"URL 返回 HTML 而不是视频（Content-Type={ctype}），可能不是直链")


def _probe(path: str) -> dict:
    """用 ffprobe 读时长/分辨率/帧率（只用于 manifest，不参与推理）。"""
    try:
        import subprocess
        r = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "v:0",
             "-show_entries", "stream=width,height,avg_frame_rate,nb_frames",
             "-show_entries", "format=duration", "-of", "json", path],
            capture_output=True, text=True, timeout=30)
        data = json.loads(r.stdout or "{}")
        st = (data.get("streams") or [{}])[0]
        dur = float((data.get("format") or {}).get("duration") or 0)
        rate = st.get("avg_frame_rate") or "0/1"
        num, _, den = rate.partition("/")
        fps = float(num) / float(den or 1) if float(den or 1) else 0.0
        return {"duration_sec": round(dur, 3), "fps": round(fps, 3),
                "width": st.get("width"), "height": st.get("height")}
    except Exception:
        return {}


def _observation_id(video_sha: str, keyframes: int, process_res: int) -> str:
    return hashlib.sha256(f"{video_sha}:{keyframes}:{process_res}".encode()).hexdigest()[:12]


# --------------------------------------------------------------------------- #
# 推理子进程
# --------------------------------------------------------------------------- #
async def _run_pipeline(video: str, out_dir: str, keyframes: int, process_res: int,
                        reuse: bool, log_path: str) -> float:
    cmd = [PY_INFER, "-u", RUN_PY,
           "--video", video,
           "--output", out_dir,
           "--keyframes", str(keyframes),
           "--process-res", str(process_res),
           "--keyframes-dir", os.path.join(out_dir, "frames")]
    if not reuse:
        cmd.append("--force")

    env = dict(os.environ)
    env["CUDA_VISIBLE_DEVICES"] = str(ARGS.gpu)
    env.setdefault("HF_HOME", os.path.join(ROOT, "models"))
    env.setdefault("HF_HUB_OFFLINE", "1")
    env.setdefault("TRANSFORMERS_OFFLINE", "1")
    env["TMPDIR"] = os.path.join(ROOT, "tmp")
    os.makedirs(env["TMPDIR"], exist_ok=True)

    t0 = time.time()
    with open(log_path, "ab") as log:
        log.write(f"\n=== {_utc_now()} {' '.join(cmd)} ===\n".encode())
        proc = await asyncio.create_subprocess_exec(
            *cmd, stdout=log, stderr=asyncio.subprocess.STDOUT,
            env=env, start_new_session=True)
        try:
            await asyncio.wait_for(proc.wait(), timeout=ARGS.inference_timeout)
        except asyncio.TimeoutError:
            _kill(proc)
            raise TimeoutError(f"推理超时（>{ARGS.inference_timeout}s），已终止子进程")
        except asyncio.CancelledError:
            _kill(proc)
            raise
        if proc.returncode != 0:
            tail = _tail(log_path)
            raise RuntimeError(f"管线退出码 {proc.returncode}\n{tail}")
    return time.time() - t0


def _kill(proc) -> None:
    try:
        if proc.returncode is None:
            os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def _tail(path: str, n: int = 40) -> str:
    try:
        with open(path, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - 8000))
            text = f.read().decode("utf-8", "replace")
        return "\n".join(text.strip().splitlines()[-n:])
    except Exception:
        return ""


# --------------------------------------------------------------------------- #
# manifest
# --------------------------------------------------------------------------- #
def _build_manifest(obs_id: str, out_dir: str, video_info: dict, params: dict,
                    elapsed: float) -> dict:
    files = []
    for name in ["geometry.npz", "semantic.npy", "labels.json", "cameras.json",
                 "transforms.json", "static_cloud.ply", "semantic_cloud.npz",
                 "structures.json", "report.json"]:
        p = os.path.join(out_dir, name)
        if os.path.exists(p):
            files.append({"name": name, "path": f"./{name}",
                          "bytes": os.path.getsize(p)})
        else:
            raise RuntimeError(f"Missing output {name}")

    vis_dir = os.path.join(out_dir, "visualization")
    vis = []
    if os.path.isdir(vis_dir):
        for name in sorted(os.listdir(vis_dir)):
            p = os.path.join(vis_dir, name)
            if os.path.isfile(p):
                vis.append({"name": name, "path": f"./visualization/{name}",
                            "bytes": os.path.getsize(p)})

    frames_dir = os.path.join(out_dir, "frames")
    kf = []
    ts_path = os.path.join(frames_dir, "timestamps.json")
    if os.path.exists(ts_path):
        try:
            kf = json.load(open(ts_path))
        except Exception:
            kf = []

    tr = {}
    try:
        tr = json.load(open(os.path.join(out_dir, "transforms.json")))
    except Exception:
        pass

    report = {}
    try:
        report = json.load(open(os.path.join(out_dir, "report.json")))
    except Exception:
        pass
    v = report.get("validation_gt") or {}
    if not (v.get("trajectory") or v.get("depth")):
        report["validation_gt"] = {"note": "TUM GT validation is only available for the TUM demo run, not for MCP calls"}

    log_file = os.path.join(out_dir, "pipeline.log")
    if os.path.exists(log_file):
        files.append({"name": "pipeline.log", "path": "./pipeline.log",
                      "bytes": os.path.getsize(log_file)})

    return {
        "schema_version": "1.0",
        "observation_id": obs_id,
        "created_at": _utc_now(),
        "coordinate_system": "Y_UP",
        "scale": "relative",
        "units": "relative DA3 units (NOT meters)",
        "floor_plane_y": 0.0 if (tr.get("gravity_alignment") or {}).get("status") == "ok" else None,
        "video": video_info,
        "parameters": params,
        "keyframes": {
            "count": len(kf),
            "resolution": (report.get("resolution") or [None, None]),
            "timestamps": [k.get("timestamp") for k in kf],
            "files": [{"index": k.get("keyframe"), "path": f"./frames/{k.get('file')}"} for k in kf],
        },
        "artifacts": files,
        "visualization": vis,
        "report": report,
        "elapsed_seconds": round(elapsed, 2),
    }


# --------------------------------------------------------------------------- #
# MCP
# --------------------------------------------------------------------------- #
mcp = FastMCP("mave-observations")

MEDIA_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp",
               "video/mp4": ".mp4", "video/quicktime": ".mov", "video/webm": ".webm",
               "video/x-msvideo": ".avi", "video/x-matroska": ".mkv"}


@mcp.custom_route("/uploads", methods=["POST"])
async def upload(request: Request):
    suffix = MEDIA_TYPES.get(request.headers.get("content-type", "").partition(";")[0])
    if not suffix:
        return JSONResponse({"error": "Unsupported media type"}, status_code=415)
    UPLOADS.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    size = 0
    tmp = tempfile.NamedTemporaryFile(dir=UPLOADS, delete=False)
    name = Path(tmp.name)
    try:
        with tmp:
            async for chunk in request.stream():
                size += len(chunk)
                if size > MAX_DOWNLOAD_BYTES:
                    return JSONResponse({"error": "Upload too large"}, status_code=413)
                tmp.write(chunk)
                digest.update(chunk)
            if not size:
                return JSONResponse({"error": "Empty input"}, status_code=400)
        token = digest.hexdigest() + suffix
        try:
            os.link(name, UPLOADS / token)
        except FileExistsError:
            pass
        return JSONResponse({"asset_id": token, "sha256": digest.hexdigest(),
                             "bytes": size, "pipeline_version": PIPELINE_VERSION})
    finally:
        name.unlink(missing_ok=True)


@mcp.tool()
async def generate_observations(
    video_uri: str = "",
    keyframes: int = 32,
    process_res: int = 504,
    reuse: bool = True,
    asset_id: str = "",
) -> dict:
    """把一张图片或一段视频转换为静态场景观测（深度/相机/语义点云/结构平面）。

    Args:
        asset_id: POST /uploads 返回的素材标识，与 video_uri 二选一。
        video_uri: 服务器本地路径（需在允许目录内）或 http(s) 视频直链。
        keyframes: 关键帧数量，1-128，默认 32。
        process_res: DA3 处理分辨率，默认 504（须 >= 224）。
        reuse: true 时若同一视频+参数已推理过则直接复用缓存。

    Returns:
        {status, observation_id, manifest_url, coordinate_system, scale, elapsed_seconds, ...}
    """
    if asset_id:
        if video_uri or not re.fullmatch(r"[0-9a-f]{64}\.(?:png|webp|jpg|mp4|mov|webm|avi|mkv)", asset_id):
            return {"status": "failed", "error": "Invalid or ambiguous asset ID"}
        video_uri = str(UPLOADS / asset_id)
    if not isinstance(video_uri, str) or not video_uri.strip():
        return {"status": "failed", "error": "video_uri 不能为空"}
    if not (1 <= keyframes <= 128):
        return {"status": "failed", "error": "keyframes 必须在 1..128"}
    if not (224 <= process_res <= 1024):
        return {"status": "failed", "error": "process_res 必须在 224..1024"}

    os.makedirs(OUT_ROOT, exist_ok=True)
    started = time.time()
    staged = None
    work = None
    try:
        # 1) 取视频（本地或下载到临时文件）
        if video_uri.startswith(("http://", "https://")):
            os.makedirs(os.path.join(OUT_ROOT, "_downloads"), exist_ok=True)
            staged = os.path.join(OUT_ROOT, "_downloads",
                                  f"{os.urandom(12).hex()}.mp4")
            await asyncio.to_thread(_download, video_uri, staged)
            src = staged
            source_kind = "url"
        else:
            src = _resolve_local(video_uri)
            source_kind = "local"

        media_kind = "image" if Path(src).suffix.lower() in (".png",".jpg",".jpeg",".webp") else "video"
        if media_kind == "image":
            keyframes = 1
        with open(src, "rb") as stream:
            sha = (await asyncio.to_thread(hashlib.file_digest, stream, "sha256")).hexdigest()
        obs_id = _observation_id(f"{PIPELINE_VERSION}:{media_kind}:{sha}", keyframes, process_res)
        cache_dir = Path(ROOT, "tmp", "observation-index")
        cache_dir.mkdir(parents=True, exist_ok=True)
        pointer = cache_dir / obs_id
        def cached():
            obs_id = pointer.read_text().strip() if pointer.exists() else pointer.name
            if not ID_RE.fullmatch(obs_id):
                raise ValueError("Invalid observation cache index")
            final_dir = os.path.join(OUT_ROOT, obs_id)
            manifest_path = os.path.join(final_dir, "manifest.json")
            if os.path.exists(manifest_path):
                m = json.load(open(manifest_path))
                return {
                    "status": "success",
                    "observation_id": obs_id,
                    "manifest_url": f"{ARGS.base_url}/artifacts/{obs_id}/manifest.json",
                    "coordinate_system": m.get("coordinate_system", "Y_UP"),
                    "scale": m.get("scale", "relative"),
                    "elapsed_seconds": 0.0,
                    "cached": True,
                    "keyframes": m.get("keyframes", {}).get("count"),
                    "artifacts": len(m.get("artifacts", [])),
                }

        if reuse and (hit := cached()):
            return hit
        async with GPU_LOCK:
            if reuse and (hit := cached()):
                return hit
            if not reuse:
                obs_id = os.urandom(6).hex()
            final_dir = os.path.join(OUT_ROOT, obs_id)
            work = tempfile.mkdtemp(prefix=".observation-", dir=os.path.dirname(OUT_ROOT))
            out_dir = work

            # 2) 把视频放进输出目录（本地文件用硬链接/复制，保证自包含）
            video_dir = os.path.join(out_dir, "input")
            os.makedirs(video_dir, exist_ok=True)
            dst_video = os.path.join(video_dir, os.path.basename(src))
            if not os.path.exists(dst_video):
                try:
                    os.link(src, dst_video)
                except OSError:
                    shutil.copy2(src, dst_video)

            # 3) 跑管线
            log_path = os.path.join(out_dir, "pipeline.log")
            elapsed = await _run_pipeline(dst_video, out_dir, keyframes, process_res, False, log_path)

            # 4) manifest
            info = {"source": video_uri, "source_kind": source_kind,
                    "sha256": sha, "size_bytes": os.path.getsize(dst_video)}
            info.update(await asyncio.to_thread(_probe, dst_video))
            manifest = _build_manifest(obs_id, out_dir,
                                       info,
                                       {"keyframes": keyframes, "process_res": process_res},
                                       elapsed)
            manifest["pipeline_version"] = PIPELINE_VERSION
            manifest["media_kind"] = media_kind
            manifest["coordinate_system"] = "Y_UP" if manifest["floor_plane_y"] is not None else "DA3_UNALIGNED"
            for item in manifest["artifacts"] + manifest["visualization"] + manifest["keyframes"]["files"]:
                target = Path(out_dir, item["path"])
                with target.open("rb") as stream:
                    item["sha256"] = hashlib.file_digest(stream, "sha256").hexdigest()
                item["bytes"] = target.stat().st_size
            with open(os.path.join(work, "manifest.json"), "w") as f:
                json.dump(manifest, f, indent=2, ensure_ascii=False)
            os.rename(work, final_dir)
            work = None
            update = pointer.with_suffix(".tmp")
            update.write_text(obs_id)
            os.replace(update, pointer)

            return {
                "status": "success",
                "observation_id": obs_id,
                "manifest_url": f"{ARGS.base_url}/artifacts/{obs_id}/manifest.json",
                "coordinate_system": manifest["coordinate_system"],
                "scale": "relative",
                "elapsed_seconds": round(elapsed, 2),
                "cached": False,
                "keyframes": manifest["keyframes"]["count"],
                "artifacts": len(manifest["artifacts"]),
            }
    except ValueError as e:
        return {"status": "failed", "error": str(e), "elapsed_seconds": round(time.time() - started, 2)}
    except TimeoutError as e:
        return {"status": "failed", "error": str(e), "reason": "timeout",
                "elapsed_seconds": round(time.time() - started, 2)}
    except asyncio.CancelledError:
        return {"status": "failed", "error": "请求被取消，推理子进程已终止", "reason": "cancelled"}
    except Exception as e:
        return {"status": "failed", "error": f"{type(e).__name__}: {e}",
                "elapsed_seconds": round(time.time() - started, 2)}
    finally:
        if work:
            shutil.rmtree(work, ignore_errors=True)
        if staged and os.path.exists(staged):
            try:
                os.unlink(staged)
            except OSError:
                pass


def build_app():
    app = mcp.streamable_http_app()
    os.makedirs(OUT_ROOT, exist_ok=True)
    app.mount("/artifacts", StaticFiles(directory=OUT_ROOT, html=False), name="artifacts")
    return app


def main() -> None:
    global ARGS
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8100)
    ap.add_argument("--gpu", default="0")
    ap.add_argument("--inference-timeout", type=int, default=3300)
    ap.add_argument("--download-timeout", type=int, default=300)
    ap.add_argument("--base-url", default=None,
                    help="返回给客户端的 artifact 基地址，默认 http://<host>:<port>")
    ap.add_argument("--allow-input-dir", action="append",
                    help="额外允许的本地视频目录（可多次指定）")
    ap.add_argument("--allow-private-urls", action="store_true",
                    help="允许下载内网 URL（默认禁止，防 SSRF）")
    ARGS = ap.parse_args()
    if not ARGS.base_url:
        ARGS.base_url = f"http://{ARGS.host}:{ARGS.port}"

    app = build_app()
    print(f"[mave-mcp] endpoint http://{ARGS.host}:{ARGS.port}/mcp | "
          f"artifacts {ARGS.base_url}/artifacts | gpu {ARGS.gpu} | "
          f"timeout {ARGS.inference_timeout}s", flush=True)
    uvicorn.run(app, host=ARGS.host, port=ARGS.port, log_level="info")


if __name__ == "__main__":
    main()

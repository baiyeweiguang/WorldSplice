# Self-host the visual observation service

WorldSplice uses this service to reconstruct editable scenes from a photo or video. DA3 estimates depth and camera parameters, Mask2Former labels each pixel, and Open3D combines the observations into a colored point cloud and structural planes. A single photo produces one observed viewpoint. All geometry uses relative scale.

If you already have access to a running service, skip to [Connect WorldSplice](#connect-worldsplice).

## Install on the GPU host

Use a Linux host with an NVIDIA GPU, a driver compatible with CUDA 12.4, Git, and Python 3.12 with the `venv` module. Optionally install `ffprobe` to record video metadata such as duration and frame rate. Run the following commands from the directory containing this README.

Create the environment for the HTTP and MCP server.

```bash
python3.12 -m venv envs/mcp
envs/mcp/bin/python -m pip install -r requirements-mcp.txt
```

Install the GPU inference environment. The script installs PyTorch, DA3, and the segmentation and geometry dependencies into `envs/da3/`.

```bash
bash install-inference.sh
```

If you already have a compatible inference environment, skip that script and set `MAVE_PYTHON` to the absolute path of its Python interpreter. The MCP server uses `envs/mcp/bin/python` and launches inference in a separate process.

## Download the model weights

Run the downloader once with the inference interpreter. It stores about 818 MB of model weights under `models/hub/` by default. To reuse a Hugging Face cache, set the same `HF_HOME` or `HF_HUB_CACHE` when downloading the weights and when starting the service. Inference loads the models from the local cache by default. [DA3-BASE weights](https://huggingface.co/depth-anything/DA3-BASE/tree/main) · [Mask2Former Swin-S ADE20K weights](https://huggingface.co/facebook/mask2former-swin-small-ade-semantic/tree/main)

```bash
"${MAVE_PYTHON:-envs/da3/bin/python}" download_models.py
```

## Start the service

On the GPU host, start the server on GPU 0 and leave it running.

```bash
envs/mcp/bin/python server.py --gpu 0
```

## Connect WorldSplice

WorldSplice connects to `http://127.0.0.1:8100/mcp` by default. If the GPU host is remote, run the following command on the computer running WorldSplice. Replace `user@gpu-host` with your SSH login and keep the tunnel open while processing references.

```bash
ssh -N -L 8100:127.0.0.1:8100 user@gpu-host
```

For a different endpoint, set `WORLDSPLICE_OBSERVATIONS_MCP` to its full MCP URL before launching WorldSplice. Attach a photo or video when creating a world or in an existing world's chat to start reconstruction.

## Where the files go

The server accepts media at `POST /uploads` and exposes one MCP tool, `generate_observations`. Uploaded media is stored in `data/uploads/`. Each reusable observation package is stored in `outputs/mcp/<observation_id>/` and contains keyframes, camera parameters, depth, segmentation, point clouds, structural planes, and diagnostic images. WorldSplice downloads the files listed in the manifest and verifies their SHA-256 hashes. Each server process runs one inference request at a time.

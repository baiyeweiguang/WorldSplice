#!/usr/bin/env bash
set -eu
cd "$(dirname "$0")"

python3.12 -m venv envs/da3
python=envs/da3/bin/python
"$python" -m pip install --index-url https://download.pytorch.org/whl/cu124 torch==2.6.0 torchvision==0.21.0
"$python" -m pip install -r requirements-inference.txt
# Install the inference API against the dependencies above, as on the reference host.
"$python" -m pip install --no-deps 'depth-anything-3 @ git+https://github.com/ByteDance-Seed/Depth-Anything-3.git@3d835ec1a5802d64a8b8b15f817a1ab54809bfe4'
"$python" -c 'import torch, open3d; from depth_anything_3.api import DepthAnything3; from transformers import AutoImageProcessor, Mask2FormerForUniversalSegmentation; print("Inference packages ready. CUDA available:", torch.cuda.is_available())'

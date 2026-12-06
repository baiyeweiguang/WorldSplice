"""Populate the same Hugging Face cache used by the offline inference workers."""
import os
from pathlib import Path

from huggingface_hub import snapshot_download


def main():
    default = Path(__file__).resolve().parent / "models"
    cache = Path(os.environ.get("HF_HUB_CACHE") or Path(os.environ.get("HF_HOME", default)) / "hub")
    for repo in ("depth-anything/DA3-BASE", "facebook/mask2former-swin-small-ade-semantic"):
        snapshot = snapshot_download(repo_id=repo, cache_dir=cache, allow_patterns=["*.json", "*.safetensors"])
        print(f"{repo} -> {snapshot}")


if __name__ == "__main__":
    main()

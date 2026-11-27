#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""下载 faster-whisper 模型到本地目录（setup.ps1 调用）。"""

import os
import sys


def main():
    if len(sys.argv) < 3:
        print("usage: download_model.py <repo_id> <local_dir>")
        return 2

    repo_id = sys.argv[1]
    local_dir = sys.argv[2]
    os.makedirs(local_dir, exist_ok=True)

    from huggingface_hub import snapshot_download

    print("下载模型：%s" % repo_id)
    print("目标目录：%s" % local_dir)
    print("镜像：%s" % os.environ.get("HF_ENDPOINT", "https://huggingface.co"))
    snapshot_download(repo_id=repo_id, local_dir=local_dir)
    print("模型下载完成。")
    return 0


if __name__ == "__main__":
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    sys.exit(main())

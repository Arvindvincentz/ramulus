#!/usr/bin/env bash
# Keep the tablet geometry audit and screenshot sweeps on the same Chinese fallback fonts.
set -euo pipefail
packages=(fontconfig fonts-noto-cjk)
if [[ "${1:-}" == "--video" ]]; then
  packages+=(ffmpeg)
fi
sudo apt-get update
sudo apt-get install -y --no-install-recommends "${packages[@]}"
fc-list :lang=zh-cn family | grep -F 'Noto Sans CJK SC' >/dev/null

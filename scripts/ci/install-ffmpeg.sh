#!/usr/bin/env bash
# Linux CI helper: install Ubuntu-signed ffmpeg packages with an optional local .deb cache.
set -euo pipefail

if command -v ffmpeg >/dev/null 2>&1; then
  exit 0
fi

cache_dir="${FFMPEG_CACHE_DIR:-}"
if [[ -n "$cache_dir" ]]; then
  mkdir -p "$cache_dir"
  shopt -s nullglob
  cached_debs=("$cache_dir"/*.deb)
  shopt -u nullglob
  if (( ${#cached_debs[@]} > 0 )); then
    if sudo dpkg -i --skip-same-version "${cached_debs[@]}" >/dev/null 2>&1 &&
      ffmpeg -version >/dev/null 2>&1; then
      echo "Installed ffmpeg from ${#cached_debs[@]} cached Ubuntu packages."
      exit 0
    fi
    echo "Cached ffmpeg packages did not satisfy current runner dependencies; refreshing via apt."
    rm -f "$cache_dir"/*.deb
  fi
fi

sudo apt-get update
if [[ -n "$cache_dir" ]]; then
  mkdir -p "$cache_dir/partial"
  sudo apt-get install -y --no-install-recommends \
    -o "dir::cache::archives=$cache_dir" \
    -o "APT::Keep-Downloaded-Packages=true" \
    ffmpeg
  sudo rm -rf "$cache_dir/partial" "$cache_dir/lock"
  sudo chown -R "$(id -u):$(id -g)" "$cache_dir"
else
  sudo apt-get install -y --no-install-recommends ffmpeg
fi
ffmpeg -version | head -n 1

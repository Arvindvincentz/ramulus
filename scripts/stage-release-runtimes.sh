#!/usr/bin/env bash
# Desktop and standalone Host ship the same checksum-pinned native tools.
set -euo pipefail
cd "$RUNNER_TEMP"
mkdir ramulus-runtimes
fetch_checked() {
  curl -fsSL --retry 4 --max-time 180 "$1" -o "$2"
  if [[ "$RUNNER_OS" == Windows ]]; then
    printf '%s  %s\n' "$3" "$2" | sha256sum -c -
  else
    printf '%s  %s\n' "$3" "$2" | shasum -a 256 -c -
  fi
}
stage_archive() {
  local url="$1" hash="$2" directory="$3"
  shift 3
  mkdir "$directory"
  if [[ "$RUNNER_OS" == Windows ]]; then
    fetch_checked "$url.zip" "$directory.zip" "$hash"
    ARCHIVE_NAME="$directory" pwsh -NoProfile -NonInteractive -Command \
      'Expand-Archive -LiteralPath ($env:ARCHIVE_NAME + ".zip") -DestinationPath $env:ARCHIVE_NAME -Force -ErrorAction Stop'
  else
    fetch_checked "$url.tar.gz" "$directory.tar.gz" "$hash"
    tar -xzf "$directory.tar.gz" -C "$directory"
  fi
  for tool in "$@"; do
    if [[ "$RUNNER_OS" == Windows ]]; then tool="$tool.exe"; fi
    cp "$(find "$directory" -type f -name "$tool" -print -quit)" "ramulus-runtimes/$tool"
    chmod +x "ramulus-runtimes/$tool"
  done
}
stage_archive "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-$UV_TARGET" "$UV_SHA256" uv-tools uv uvx
if [[ "$RG_TARGET" == source ]]; then
  fetch_checked "https://static.crates.io/crates/ripgrep/ripgrep-$RIPGREP_VERSION.crate" rg.crate "$RG_SHA256"
  tar -xzf rg.crate
  PCRE2_SYS_STATIC=1 CARGO_PROFILE_RELEASE_STRIP=debuginfo cargo install \
    --locked --features pcre2 --path "ripgrep-$RIPGREP_VERSION" --root "$PWD/rg-build"
  cp rg-build/bin/rg ramulus-runtimes/
else
  stage_archive "https://github.com/BurntSushi/ripgrep/releases/download/$RIPGREP_VERSION/ripgrep-$RIPGREP_VERSION-$RG_TARGET" "$RG_SHA256" rg-tools rg
fi
if [[ "$RUNNER_OS" == macOS ]]; then
  otool -L ramulus-runtimes/rg | awk 'NR > 1 && $1 !~ /^\/(usr\/lib|System\/Library)\// {print; exit 1}'
fi
ramulus-runtimes/uv --version
ramulus-runtimes/uvx --version
ramulus-runtimes/rg --version
printf 'Ramulus\n' | ramulus-runtimes/rg --pcre2 '(?<=Ramu)lus'

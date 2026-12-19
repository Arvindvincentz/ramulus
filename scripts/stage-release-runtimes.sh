#!/usr/bin/env bash
# Desktop and standalone Host ship the same checksum-pinned native tools from scripts/runtime-pins.json.
set -euo pipefail
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ -n "${RUNTIME_TARGET:-}" ]]; then
  eval "$(
    node --input-type=module - "$repo_root/scripts/runtime-pins.json" "$RUNTIME_TARGET" <<'JS'
import { readFileSync } from "node:fs";
const [file, target] = process.argv.slice(2);
const pins = JSON.parse(readFileSync(file, "utf8"));
const uv = pins.uv?.targets?.[target];
const rg = pins.rg?.targets?.[target];
if (!uv || !rg) throw new Error(`Unknown runtime pin target: ${target}`);
const q = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;
console.log(`export UV_VERSION=${q(pins.uv.version)}`);
console.log(`export RIPGREP_VERSION=${q(pins.rg.version)}`);
console.log(`export UV_TARGET=${q(uv.target)}`);
console.log(`export UV_SHA256=${q(uv.sha256)}`);
console.log(`export RG_TARGET=${q(rg.target)}`);
console.log(`export RG_SHA256=${q(rg.sha256)}`);
JS
  )"
fi
cd "$RUNNER_TEMP"
rm -rf ramulus-runtimes uv-tools rg-tools rg-build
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
stage_uv() {
  stage_archive "https://github.com/astral-sh/uv/releases/download/$UV_VERSION/uv-$UV_TARGET" "$UV_SHA256" uv-tools uv uvx
}

stage_ripgrep() {
  if [[ "$RG_TARGET" == source ]]; then
    fetch_checked "https://static.crates.io/crates/ripgrep/ripgrep-$RIPGREP_VERSION.crate" rg.crate "$RG_SHA256"
    tar -xzf rg.crate
    PCRE2_SYS_STATIC=1 CARGO_PROFILE_RELEASE_STRIP=debuginfo cargo install \
      --locked --features pcre2 --path "ripgrep-$RIPGREP_VERSION" --root "$PWD/rg-build"
    cp rg-build/bin/rg ramulus-runtimes/
  else
    stage_archive "https://github.com/BurntSushi/ripgrep/releases/download/$RIPGREP_VERSION/ripgrep-$RIPGREP_VERSION-$RG_TARGET" "$RG_SHA256" rg-tools rg
  fi
}

# uv and ripgrep are independent pinned inputs. Overlap the download and the
# optional source build while collecting both statuses before failing.
stage_uv &
uv_pid=$!
stage_ripgrep &
rg_pid=$!
uv_status=0
rg_status=0
wait "$uv_pid" || uv_status=$?
wait "$rg_pid" || rg_status=$?
if (( uv_status != 0 )); then exit "$uv_status"; fi
if (( rg_status != 0 )); then exit "$rg_status"; fi
if [[ "$RUNNER_OS" == macOS ]]; then
  otool -L ramulus-runtimes/rg | awk 'NR > 1 && $1 !~ /^\/(usr\/lib|System\/Library)\// {print; exit 1}'
fi
ramulus-runtimes/uv --version
ramulus-runtimes/uvx --version
ramulus-runtimes/rg --version
printf 'Ramulus\n' | ramulus-runtimes/rg --pcre2 '(?<=Ramu)lus'

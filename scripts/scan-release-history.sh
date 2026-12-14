#!/usr/bin/env bash
# Linux x64 CI. Keep the scanner outside the source tree and verify before execution.
# Scans full history (HEAD) by default; set GITLEAKS_LOG_OPTS="<base>..HEAD" for incremental PR scans.
set -euo pipefail
log_opts="${GITLEAKS_LOG_OPTS:-HEAD}"
if [[ "$log_opts" == "HEAD" && $(git rev-parse --is-shallow-repository) != false ]]; then
  echo "History scan requires a full checkout" >&2
  exit 1
fi
scan_dir=$(mktemp -d)
trap 'rm -rf "$scan_dir"' EXIT
gitleaks_version="8.30.1"
gitleaks_sha256="551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb"
gitleaks_archive="gitleaks_${gitleaks_version}_linux_x64.tgz"
cache_dir="${GITLEAKS_CACHE_DIR:-}"
cached_archive="${cache_dir:+$cache_dir/$gitleaks_archive}"

if [[ -n "$cached_archive" && -f "$cached_archive" ]] &&
  printf '%s  %s\n' "$gitleaks_sha256" "$cached_archive" | sha256sum --check --status; then
  cp "$cached_archive" "$scan_dir/gitleaks.tgz"
else
  curl --fail --silent --show-error --location --max-time 90 --retry 2 \
    "https://github.com/gitleaks/gitleaks/releases/download/v${gitleaks_version}/gitleaks_${gitleaks_version}_linux_x64.tar.gz" \
    --output "$scan_dir/gitleaks.tgz"
  printf '%s  %s\n' "$gitleaks_sha256" "$scan_dir/gitleaks.tgz" | sha256sum --check
  if [[ -n "$cache_dir" ]]; then
    mkdir -p "$cache_dir"
    cp "$scan_dir/gitleaks.tgz" "$cached_archive.tmp.$$"
    mv "$cached_archive.tmp.$$" "$cached_archive"
  fi
fi
tar -xzf "$scan_dir/gitleaks.tgz" -C "$scan_dir" gitleaks
# The root cannot record its own commit ID. Bind reviewed findings to its exact
# file contents before materializing normal, commit-specific fingerprints.
ignore="$scan_dir/.gitleaksignore"
cp .gitleaksignore "$ignore"
if root=$(git rev-list --max-parents=0 --first-parent HEAD 2>/dev/null) && [[ -n "$root" ]]; then
  while IFS=: read -r marker path rule line; do
    [[ "$marker" == "# root-blob "* ]] || continue
    blob=$(git rev-parse --verify "$root:$path" 2>/dev/null || true)
    if [[ -n "$blob" && "$marker" == "# root-blob $blob" ]]; then
      printf '%s:%s:%s:%s\n' "$root" "$path" "$rule" "$line" >> "$ignore"
    fi
  done < .gitleaksignore
fi
"$scan_dir/gitleaks" git --gitleaks-ignore-path "$ignore" --no-banner --redact=100 --log-opts="$log_opts" .

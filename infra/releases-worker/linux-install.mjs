// Pin both architectures to one manifest snapshot. Only canonical names,
// hashes and numeric sizes can enter the shell program.
export function linuxInstaller(entry, channel) {
  const host = entry?.host;
  const version = host?.version;
  if (
    typeof version !== "string" ||
    !/^\d+\.\d+\.\d+(?:-beta\.\d+)?$/.test(version) ||
    version.includes("-beta.") !== (channel === "beta") ||
    host.tag !== `v${version}`
  ) return null;

  const rows = [];
  for (const [arch, machine] of [["arm64", "aarch64|arm64"], ["x64", "x86_64|amd64"]]) {
    const asset = host.portable?.[`linux-${arch}`];
    const name = `ramulus-ai-host-linux-${arch}-gnu-${version}.tar.gz`;
    if (!asset || asset.name !== name || typeof asset.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(asset.sha256) ||
      !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > 1024 ** 3 ||
      !["https://releases.ramulus.dev", "https://github.com/ramulus-ai/ramulus/releases/download"]
        .some(base => asset.url === `${base}/${host.tag}/${name}`)) return null;
    rows.push(`    ${machine}) file=${name} size=${asset.size} digest=${asset.sha256} ;;`);
  }

  return `#!/usr/bin/env bash
# Ramulus Linux Host · ${channel} · ${version}
# Parse the entire function before making any changes, including when piped.
ramulus_install_linux() {
  set -euo pipefail
  umask 077
  say() {
    case "$LANGUAGE_HINT" in zh*|yue*) printf '%s\\n' "$2" >&2 ;; *) printf '%s\\n' "$1" >&2 ;; esac
  }
  LANGUAGE_HINT=\${RAMULUS_LOCALE:-\${LC_ALL:-\${LANG:-en}}}
  if [[ $EUID == 0 || "\${HOME:-}" != /* || -n \${RAMULUS_AGENT_TOKEN:-}\${RAMULUS_AGENT_ID:-} ]]; then
    say 'Run as a regular user outside an Agent session.' '请在 Agent 会话外以普通用户运行。'
    return 1
  fi
  if [[ $(uname -s) != Linux ]] || ! getconf GNU_LIBC_VERSION >/dev/null 2>&1; then
    say 'Requires Linux with glibc.' '需要使用 glibc 的 Linux。'
    return 1
  fi
  case "$(uname -m)" in
${rows.join("\n")}
    *) say 'Use Linux x64 or ARM64.' '请使用 Linux x64 或 ARM64。'; return 1 ;;
  esac
  for tool in curl tar sha256sum mktemp wc; do
    if ! command -v "$tool" >/dev/null; then say "Missing $tool" "缺少 $tool"; return 1; fi
  done
  parent="$HOME/.local/opt"
  dest="$parent/ramulus-host"
  if [[ -e "$dest" || -L "$dest" ]]; then
    say 'Existing installation preserved. To resume with a compatible build, run' '已保留原安装。版本兼容时可运行以下命令继续配置'
    echo '~/.local/opt/ramulus-host/ramulus-host onboard' >&2
    return 1
  fi
  mkdir -p -- "$parent"
  stage=$(mktemp -d "$parent/.ramulus-install.XXXXXXXX")
  trap 'rm -rf -- "$stage"' EXIT
  say "Downloading $file" "正在下载 $file"
  curl -q -fsSL --proto '=https' --proto-redir '=https' --retry 2 --connect-timeout 20 --max-time 600 \\
    --max-filesize "$size" -o "$stage/archive" "https://releases.ramulus.dev/v${version}/$file"
  if [[ $(wc -c < "$stage/archive") -ne $size ]] || ! (cd "$stage" && printf '%s  archive\\n' "$digest" | sha256sum -c - >/dev/null); then
    say 'Download verification failed.' '下载校验失败。'
    return 1
  fi
  unset TAR_OPTIONS
  tar -xzf "$stage/archive" --no-same-owner -C "$stage"
  if [[ ! -x "$stage/ramulus-host/ramulus-host" || ! -f "$stage/ramulus-host/linux-onboard.mjs" ]]; then
    say 'This release does not include guided Linux setup.' '此发行版未包含 Linux 安装向导。'
    return 1
  fi
  mv -Tn -- "$stage/ramulus-host" "$dest"
  [[ ! -e "$stage/ramulus-host" ]] || return 1
  rm -rf -- "$stage"
  trap - EXIT
  say 'Installed. To resume later, run' '已安装。以后可运行以下命令继续配置'
  echo '~/.local/opt/ramulus-host/ramulus-host onboard' >&2
  if [[ -t 1 && -t 2 ]] && ( : </dev/tty ) 2>/dev/null; then
    exec "$dest/ramulus-host" onboard </dev/tty
  fi
}
ramulus_install_linux
`;
}

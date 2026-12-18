const pattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/;
const nightlyPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-nightly\.(0|[1-9]\d*)$/;

export function releaseVersion(tag) {
  if (typeof tag !== "string" || !pattern.test(tag) || tag.length > 64)
    throw new Error("Expected vMAJOR.MINOR.PATCH or vMAJOR.MINOR.PATCH-beta.N");
  return tag.slice(1);
}

export function buildVersion(version) {
  if (typeof version !== "string" || version.length > 64) throw new Error("Invalid build version");
  if (nightlyPattern.test(version)) return version;
  if (!pattern.test(`v${version}`)) throw new Error("Invalid build version");
  return releaseVersion(`v${version}`);
}

export function nativeBuildVersion(version) {
  const checked = buildVersion(version);
  const match = nightlyPattern.exec(checked);
  if (!match) return checked;
  const sequence = BigInt(match[4]);
  const base = 65536n;
  if (sequence >= base ** 3n) throw new Error("Nightly sequence exceeds native build number range");
  const major = sequence / base ** 2n;
  const minor = (sequence / base) % base;
  const patch = sequence % base;
  return `${major}.${minor}.${patch}`;
}

function parts(tag) {
  const m = pattern.exec(tag);
  return [BigInt(m[1]), BigInt(m[2]), BigInt(m[3]), m[4] === undefined ? null : BigInt(m[4])];
}

export function compareReleaseTags(a, b) {
  const right = parts(b);
  for (const [i, value] of parts(a).entries()) {
    if (value === right[i]) continue;
    return value === null || (right[i] !== null && value > right[i]) ? 1 : -1;
  }
  return 0;
}

// An open beta series graduates to its stable version. After stable, start the next patch.
export function selectVersion(tags, channel, requested = "") {
  if (!["beta", "stable"].includes(channel)) throw new Error("Unknown release channel");
  const sorted = tags.filter((t) => pattern.test(t)).sort(compareReleaseTags);
  const latest = sorted.at(-1);
  const [major, minor, patch, beta] = latest ? parts(latest) : [0n, 1n, 0n, 0n];
  const base = `v${major}.${minor}.${patch + (beta === null ? 1n : 0n)}`;
  const tag = requested || (channel === "beta" ? `${base}-beta.${(beta ?? 0n) + 1n}` : base);
  const version = releaseVersion(tag);
  if (version.includes("-beta.") !== (channel === "beta")) throw new Error("Release channel and tag disagree");
  if (latest && compareReleaseTags(tag, latest) <= 0) throw new Error(`Choose a version newer than ${latest}`);
  const previous = channel === "beta" ? latest : sorted.filter((t) => !t.includes("-beta.")).at(-1);
  return { tag, version, channel, previous: previous ?? "" };
}

export function releaseSummary(input) {
  if (typeof input !== "string" || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(input) || input.length > 160)
    throw new Error("Expected one line of up to 160 characters");
  return input.trim();
}

export function updateSummary(subject) {
  return subject
    .replace(/^\[important\] /, "")
    .replace(/^v?\d+\.\d+\.\d+(?:-beta\.\d+)?(?:\s+[-·—:]?\s*|$)/, "")
    .trim()
    .slice(0, 160);
}

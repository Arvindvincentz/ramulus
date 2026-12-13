const pattern = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-beta\.(0|[1-9]\d*))?$/;

export function releaseVersion(tag) {
  if (typeof tag !== "string" || !pattern.test(tag) || tag.length > 64)
    throw new Error("Expected vMAJOR.MINOR.PATCH or vMAJOR.MINOR.PATCH-beta.N");
  return tag.slice(1);
}

function parts(tag) {
  const m = pattern.exec(tag);
  return [BigInt(m[1]), BigInt(m[2]), BigInt(m[3]), m[4] === undefined ? null : BigInt(m[4])];
}

function compare(a, b) {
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
  const sorted = tags.filter((t) => pattern.test(t)).sort(compare);
  const latest = sorted.at(-1);
  const [major, minor, patch, beta] = latest ? parts(latest) : [0n, 1n, 0n, 0n];
  const base = `v${major}.${minor}.${patch + (beta === null ? 1n : 0n)}`;
  const tag = requested || (channel === "beta" ? `${base}-beta.${(beta ?? 0n) + 1n}` : base);
  const version = releaseVersion(tag);
  if (version.includes("-beta.") !== (channel === "beta")) throw new Error("Release channel and tag disagree");
  if (latest && compare(tag, latest) <= 0) throw new Error(`Choose a version newer than ${latest}`);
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

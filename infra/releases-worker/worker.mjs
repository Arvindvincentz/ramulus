import { linuxInstaller } from "./linux-install.mjs";
import { githubDownloads } from "./nightly-github.mjs";
// Cloudflare Worker for `releases.ramulus.dev`.
// Phase 1: serves `channels.json` / `stable.json` / `beta.json` from Cloudflare KV (falling back
// to the latest GitHub Release if KV has not been populated yet) and 302-redirects `/download/*`
// and `/v<version>/<file>` to GitHub Releases.
// Future Phase 2: bind an R2 bucket as `RELEASES_R2` to stream `/v<version>/<file>` directly with
// zero egress fees — zero client or URL changes required.

import { serveNightly } from "./nightly-download.mjs";

const REPO = "ramulus-ai/ramulus";
const GITHUB_DOWNLOADS = `https://github.com/${REPO}/releases/download/`;
const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "cache-control": "public, max-age=60, stale-while-revalidate=300",
  "access-control-allow-origin": "*",
};

async function readChannels(env) {
  if (env.RELEASES_KV) {
    const stored = await env.RELEASES_KV.get("channels.json");
    if (stored) return JSON.parse(stored);
  }
  const latest = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
    headers: { "user-agent": "ramulus-releases-worker", accept: "application/vnd.github+json" },
  });
  if (!latest.ok) return null;
  const release = await latest.json();
  const asset = release.assets?.find((a) => a.name === "channels.json");
  if (!asset?.browser_download_url) return null;
  const res = await fetch(asset.browser_download_url, {
    headers: { "user-agent": "ramulus-releases-worker" },
  });
  if (!res.ok) return null;
  return await res.json();
}

function resolveDownloadAsset(entry, rawTarget) {
  if (!entry) return null;
  const isChecksum = rawTarget.endsWith(".sha256");
  const target = isChecksum ? rawTarget.slice(0, -7) : rawTarget;

  let asset = null;
  if (target === "linux-driver-source") {
    asset = entry.desktop?.linuxDriverSource ?? null;
  } else if (entry.desktop?.installers?.[target]) {
    asset = entry.desktop.installers[target];
  } else if (target.startsWith("portable-")) {
    asset = entry.host?.portable?.[target.slice("portable-".length)] ?? null;
  } else if (target.startsWith("host-")) {
    asset = entry.host?.targets?.[target.slice("host-".length)] ?? null;
  } else if (target === "android-apk") {
    asset = entry.mobile?.android?.apk ?? null;
  } else if (target === "ios-testflight" && !isChecksum) {
    const url = entry.mobile?.ios?.testflightUrl ?? entry.mobile?.ios?.appStoreUrl ?? null;
    return url ? { kind: "redirect", location: url } : null;
  }

  if (!asset?.url) return null;
  if (isChecksum) {
    if (typeof asset.sha256 === "string" && /^[a-f0-9]{64}$/.test(asset.sha256) && typeof asset.name === "string") {
      return { kind: "checksum", name: asset.name, body: `${asset.sha256}  ${asset.name}\n` };
    }
    return { kind: "redirect", location: `${GITHUB_DOWNLOADS}${entry.tag}/SHA256SUMS` };
  }
  return { kind: "redirect", location: asset.url };
}

function renderWindowsInstallScript(defaultChannel = "stable") {
  const safeChannel = defaultChannel === "beta" ? "beta" : "stable";
  return [
    `param([ValidateSet("stable", "beta")][string]$Channel = "${safeChannel}")`,
    '$ErrorActionPreference = "Stop"',
    "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12",
    '$manifest = Invoke-RestMethod -Uri "https://releases.ramulus.dev/channels.json" -TimeoutSec 20',
    "$entry = $manifest.channels.$Channel",
    'if (-not $entry -or -not $entry.desktop -or -not $entry.desktop.installers."win-x64") {',
    '  throw "No Windows installer found for channel: $Channel"',
    "}",
    '$asset = $entry.desktop.installers."win-x64"',
    '$version = $entry.desktop.version',
    'if (($Channel -eq "beta") -ne ($version -match "-beta\\.[0-9]+$")) { throw "Unexpected Windows channel" }',
    'if ($entry.desktop.tag -cne "v$version" -or $asset.name -cne "Ramulus-$version-win-x64.exe") { throw "Unexpected Windows version" }',
    'if ($asset.name -notmatch "^Ramulus-[0-9]+\\.[0-9]+\\.[0-9]+(?:-beta\\.[0-9]+)?-win-x64\\.exe$") {',
    '  throw "Unexpected Windows installer filename: $($asset.name)"',
    "}",
    'if ($asset.url -cnotin @("https://github.com/ramulus-ai/ramulus/releases/download/v$version/$($asset.name)", "https://releases.ramulus.dev/v$version/$($asset.name)")) {',
    '  throw "Untrusted Windows installer URL: $($asset.url)"',
    "}",
    'if ($asset.sha256 -notmatch "^[a-f0-9]{64}$") { throw "Invalid SHA-256 digest in release manifest" }',
    "$dest = Join-Path $env:TEMP $asset.name",
    'Write-Host "Downloading $($asset.name) ($Channel)..."',
    "Invoke-WebRequest -Uri $asset.url -OutFile $dest -UseBasicParsing",
    "try {",
    "  $actualSize = (Get-Item -LiteralPath $dest).Length",
    '  if ($actualSize -ne [int64]$asset.size) { throw "Size mismatch: expected $($asset.size), got $actualSize" }',
    "  $actualHash = (Get-FileHash -LiteralPath $dest -Algorithm SHA256).Hash.ToLowerInvariant()",
    '  if ($actualHash -ne $asset.sha256.ToLowerInvariant()) { throw "SHA-256 verification failed for $($asset.name)" }',
    "} catch {",
    "  Remove-Item -LiteralPath $dest -Force -ErrorAction SilentlyContinue",
    "  throw",
    "}",
    'Write-Host "SHA-256 verified ($actualHash). Launching Ramulus installer..."',
    "Start-Process -FilePath $dest",
    "",
  ].join("\n");
}

// Only the human-facing landing page moves to the site. Preserve the original
// HTML response for machine probes and the explicit no-script fallback.
function nightlyLanding(request, url) {
  const site = url.hostname === "ramulus.dev";
  const browser = request.headers.get("sec-fetch-dest") === "document" ||
    request.headers.get("accept")?.includes("text/html");
  if (!site && (!browser || url.searchParams.get("view") === "basic")) return null;
  const language = url.searchParams.get("lang") || request.headers.get("accept-language")?.split(/[,;]/)[0] || "en";
  const [base, region] = language.toLowerCase().split("-");
  let prefix = "";
  if (base === "zh") prefix = ["tw", "hk", "hant"].includes(region) ? "/zh-TW" : "/zh-CN";
  else if (base === "pt") prefix = "/pt-BR";
  else if (["ja", "ko", "fr", "es", "de", "ru"].includes(base)) prefix = "/" + base;
  return new Response(null, {
    status: 302,
    headers: {
      location: `https://ramulus.dev${prefix}/download/nightly/`,
      vary: "Accept, Accept-Language, Sec-Fetch-Dest",
      "cache-control": "no-store",
    },
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, HEAD, OPTIONS" },
      });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/nightly" || path === "/nightly/") {
      const redirect = nightlyLanding(request, url);
      if (redirect) return redirect;
    }
    if (path === "/download/stable" || path === "/download/stable/") return Response.redirect("https://ramulus.dev/download/", 302);
    if (path === "/download/beta" || path === "/download/beta/") return Response.redirect("https://ramulus.dev/download/beta/", 302);
    if (path === "/nightly" || path.startsWith("/nightly/")) return serveNightly(request, env.NIGHTLY_STORE ?? githubDownloads());

    const frontend = /^\/frontend\/v1\/(desktop|android)\/(stable|beta|nightly)\/(\d{1,9}\.\d{1,9}\.\d{1,9}(?:-(?:beta|nightly)\.\d{1,9})?)\/index\.json$/.test(path);
    const archive = /^\/frontend\/v1\/assets\/[a-f0-9]{64}\.gz$/.test(path);
    if (frontend || archive) {
      const bytes = await env.RELEASES_KV?.get(path.slice(1), "arrayBuffer");
      if (!bytes) return new Response(null, {status:404,headers:{"cache-control":"no-store"}});
      return new Response(request.method==="HEAD"?null:bytes, {headers:{
        "content-type":archive?"application/octet-stream":"application/json; charset=utf-8",
        "x-content-type-options":"nosniff",
        "cache-control":archive?"public, max-age=31536000, immutable":"no-store",
      }});
    }

    if (path === "/policy-v1.json") {
      const policy = await env.RELEASES_KV?.get("policy-v1.json");
      const headers = { ...JSON_HEADERS, "cache-control": "public, max-age=60, must-revalidate" };
      if (!policy) return new Response(null, { status: 404, headers });
      return new Response(request.method === "HEAD" ? null : policy, { headers });
    }

    if (path === "/channels.json" || path === "/stable.json" || path === "/beta.json") {
      const manifest = await readChannels(env);
      if (!manifest) return new Response(JSON.stringify({ error: "Release manifest unavailable" }), { status: 503, headers: JSON_HEADERS });
      if (path === "/channels.json") {
        return new Response(JSON.stringify(manifest, null, 2), { status: 200, headers: JSON_HEADERS });
      }
      const channel = path === "/beta.json" ? "beta" : "stable";
      const data = manifest.channels?.[channel];
      if (!data) return new Response(JSON.stringify({ error: `No ${channel} release` }), { status: 404, headers: JSON_HEADERS });
      return new Response(
        JSON.stringify({ schema: 1, updatedAt: manifest.updatedAt, channel, ...data }, null, 2),
        { status: 200, headers: JSON_HEADERS },
      );
    }

    if (path === "/install.sh") {
      const channel = url.searchParams.get("channel") ?? "stable";
      if (!["stable", "beta"].includes(channel)) return new Response("Unknown channel", { status: 400 });
      const manifest = await readChannels(env);
      const script = linuxInstaller(manifest?.channels?.[channel], channel);
      if (!script) return new Response("Linux installer unavailable", { status: 503 });
      return new Response(request.method === "HEAD" ? null : script, {
        headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=60" },
      });
    }

    if (path === "/install.ps1") {
      const requested = url.searchParams.get("channel") === "beta" ? "beta" : "stable";
      return new Response(request.method === "HEAD" ? null : renderWindowsInstallScript(requested), {
        status: 200,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "public, max-age=300",
          "access-control-allow-origin": "*",
        },
      });
    }

    const dlMatch = /^\/download\/(stable|beta)\/([a-z0-9._-]+)$/.exec(path);
    if (dlMatch) {
      const [, channel, target] = dlMatch;
      const manifest = await readChannels(env);
      const resolved = resolveDownloadAsset(manifest?.channels?.[channel], target);
      if (!resolved) return new Response("Download target not found", { status: 404 });
      if (resolved.kind === "checksum") {
        return new Response(request.method === "HEAD" ? null : resolved.body, {
          status: 200,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "content-disposition": `attachment; filename="${resolved.name.replace(/[^A-Za-z0-9._-]/g, "_")}.sha256"`,
            "cache-control": "public, max-age=60, stale-while-revalidate=300",
            "access-control-allow-origin": "*",
          },
        });
      }
      return new Response(null, {
        status: 302,
        headers: {
          location: resolved.location,
          "cache-control": "public, max-age=60, stale-while-revalidate=300",
        },
      });
    }

    const assetMatch = /^\/(v\d+\.\d+\.\d+(?:-beta\.\d+)?)\/([a-zA-Z0-9][a-zA-Z0-9._-]+)$/.exec(path);
    if (assetMatch) {
      const [, tag, filename] = assetMatch;
      if (env.RELEASES_R2) {
        const obj = await env.RELEASES_R2.get(`${tag}/${filename}`);
        if (obj) {
          const headers = new Headers();
          obj.writeHttpMetadata(headers);
          headers.set("etag", obj.httpEtag);
          headers.set("cache-control", "public, max-age=31536000, immutable");
          return new Response(request.method === "HEAD" ? null : obj.body, { status: 200, headers });
        }
      }
      return new Response(null, {
        status: 302,
        headers: {
          location: `${GITHUB_DOWNLOADS}${tag}/${filename}`,
          "cache-control": "public, max-age=300",
        },
      });
    }

    return new Response("Not Found", { status: 404 });
  },
};

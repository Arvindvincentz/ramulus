# `releases.ramulus.dev` Cloudflare Worker

[简体中文](README.zh-CN.md) · [Nightly operations](../../docs/en/engineering/nightly-builds.md)

Lightweight edge router serving Ramulus's canonical release manifest and stable download redirects.

## Routes

- `GET /channels.json` · `GET /stable.json` · `GET /beta.json` — Release channel metadata (60s edge cache, CORS enabled). Reads from Cloudflare KV (`RELEASES_KV`) updated by `.github/workflows/post-release.yml`, falling back to the latest GitHub Release's `channels.json` asset if KV is empty.
- `GET /download/{stable|beta}/{target}` — `302` redirect to the exact versioned asset for:
  - Desktop: `mac-arm64`, `mac-x64`, `win-x64`, `linux-appimage`, `linux-deb`, `linux-rpm`, `linux-driver-source`
  - Portable Linux Host: `portable-linux-x64`, `portable-linux-arm64`
  - Native Host archives: `host-darwin-arm64`, `host-darwin-x64`, `host-win32-x64`, `host-linux-x64-gnu`, `host-linux-arm64-gnu`
  - Mobile: `android-apk`, `ios-testflight`
- `GET /download/{stable|beta}/{target}.sha256` — Returns `200 text/plain` (`<sha256>  <filename>`) synthesized directly from `channels.json` (eliminating individual `.sha256` sidecars on GitHub Releases).
- `GET /install.ps1[?channel=stable|beta]` — Serves an auditable PowerShell installer script that downloads the Windows installer from `channels.json`, enforces exact size and SHA-256 verification via `Get-FileHash`, and launches the per-user NSIS installer without browser Mark-of-the-Web prompts.
- `GET /v{version}/{filename}` — Streams from optional `RELEASES_R2` bucket when bound, otherwise `302`-redirects to GitHub Releases.

## Nightly

The Worker reads a **private, dedicated R2 bucket** through the optional `NIGHTLY_R2` binding. Without that binding the download page shows an empty state and the feeds return 404. Nightly requests never consult the official KV data or GitHub Releases.

- `/nightly/` serves the download page. Choose English with `?lang=en` or Simplified Chinese with `?lang=zh-CN`.
- `/nightly/manifest.json` and `/nightly/nightly{,-mac,-linux}.yml` resolve through the first published entry in `nightly/index.json`. The Worker checks the recorded manifest digest and the file list. Keep these URLs out of cache rules.
- `/nightly/builds/<version>/<file>` supports GET, HEAD and single byte ranges. Only retained published builds are visible. Leave the bucket's public development URL and direct custom domains disabled.

After approval, create the bucket, enable the commented binding in [wrangler.toml](wrangler.toml) and set the same bucket name in the protected [Nightly workflow](../../.github/workflows/nightly-build.yml). Limit the S3 API credentials to the dedicated bucket. No write credentials belong in the Worker. Run `node --test scripts/release-nightly.test.mjs scripts/release-channels.test.mjs` from the repository root before deployment.

## Deploy

1. Create a Cloudflare KV namespace (`wrangler kv namespace create RELEASES_KV`) and paste its ID into `wrangler.toml`.
2. Deploy with `wrangler deploy`.
3. Add `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_RELEASES_KV_NAMESPACE_ID`, and a KV-Write `CLOUDFLARE_API_TOKEN` to the GitHub `release` environment so `.github/workflows/post-release.yml` updates `channels.json` automatically on every published release.

After approval, configure the [separate Web Worker](wrangler.nightly-web.toml) on `nightly.ramulus.app` with the same private bucket. Deploy the Cloud API migration for the independent vault and the exact Nightly OAuth callbacks first. Keep the production and beta Workers unchanged. The Web Worker checks the current release index, manifest digest, `web-assets.json` and the SHA-256 of each range read from `web.tar`. It never extracts the archive. Entry pages are uncached. Only hashed assets can use a retained release. Missing release data yields HTTP 503. Unknown paths yield 404.

Run `node scripts/release-nightly-probe.mjs <version> <sha> <manifest-sha256>` from the repository root after a pointer change. It needs no write credentials. It checks all three update feeds, a ranged GET and ETag for every listed object, the hosted PWA identity, invitation and callback routes and an entry chunk. Check the current pointer before withdrawing a failed build. A probe failure cannot authorize changing a newer release.

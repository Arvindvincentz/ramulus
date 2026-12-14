# `releases.ramulus.dev` Cloudflare Worker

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

## Deploy

1. Create a Cloudflare KV namespace (`wrangler kv namespace create RELEASES_KV`) and paste its ID into `wrangler.toml`.
2. Deploy with `wrangler deploy`.
3. Add `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_RELEASES_KV_NAMESPACE_ID`, and a KV-Write `CLOUDFLARE_API_TOKEN` to the GitHub `release` environment so `.github/workflows/post-release.yml` updates `channels.json` automatically on every published release.

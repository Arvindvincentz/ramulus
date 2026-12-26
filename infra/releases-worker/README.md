# `releases.ramulus.dev` Cloudflare Worker

[简体中文](README.zh-CN.md) · [Nightly operations](../../docs/en/engineering/nightly-builds.md)

Lightweight edge router serving Ramulus's canonical release manifest and stable download redirects.

## Routes

- `GET /channels.json` · `GET /stable.json` · `GET /beta.json` — Release channel metadata (60s edge cache, CORS enabled). Reads from Cloudflare KV (`RELEASES_KV`) updated by `.github/workflows/post-release.yml`, falling back to the latest GitHub Release's `channels.json` asset if KV is empty.
- `GET /download/{stable|beta}/` redirects to the matching download page on `ramulus.dev`.
- `GET /download/{stable|beta}/{target}` — `302` redirect to the exact versioned asset for:
  - Desktop: `mac-arm64`, `mac-x64`, `win-x64`, `linux-appimage`, `linux-deb`, `linux-rpm`, `linux-driver-source`
  - Portable Linux Host: `portable-linux-x64`, `portable-linux-arm64`
  - Native Host archives: `host-darwin-arm64`, `host-darwin-x64`, `host-win32-x64`, `host-linux-x64-gnu`, `host-linux-arm64-gnu`
  - Mobile: `android-apk`, `ios-testflight`
- `GET /download/{stable|beta}/{target}.sha256` — Returns `200 text/plain` (`<sha256>  <filename>`) synthesized directly from `channels.json` with the attachment name `<filename>.sha256`.
- `GET /install.sh[?channel=stable|beta]` on the releases domain or the exact `ramulus.dev/install.sh` route serves the [Linux installer](linux-install.mjs). It binds both glibc architectures to one manifest revision. A missing or inconsistent release returns 503. Enable the route alongside a release containing the Linux onboarding helper. [Client instructions](../../scripts/npm/host/README.md#guided-installation-and-pairing)
- `GET /install.ps1[?channel=stable|beta]` — Serves an auditable PowerShell installer script that downloads the Windows installer from `channels.json`, enforces exact size and SHA-256 verification via `Get-FileHash`, and launches the per-user NSIS installer without browser Mark-of-the-Web prompts.
- `GET /v{version}/{filename}` — Streams from optional `RELEASES_R2` bucket when bound, otherwise `302`-redirects to GitHub Releases.
- `GET /policy-v1.json` and `HEAD /policy-v1.json` serve the signed [release policy](../../docs/en/engineering/releases.md#signed-release-policy) from its own KV key with a 60-second cache. Missing configuration returns 404. The Worker holds no signing key and never synthesizes a policy from release metadata.

[Direct frontend patches](../../docs/en/engineering/releases.md#direct-frontend-patches) use `GET` or `HEAD` on `/frontend/v1/{desktop|android}/{stable|beta|nightly}/{shell}/index.json` and `/frontend/v1/assets/{sha256}.gz`. Serve the signed pointer uncached and the content-addressed gzip bytes as immutable binary without a content encoding. The Worker only reads KV. Keep each channel's private signing key in the corresponding protected environment.

## Nightly

The two exact website paths `ramulus.dev/nightly` and `ramulus.dev/nightly/` redirect to the localized Nightly page under `ramulus.dev/download/nightly/`. Other website routes stay on the existing site Worker.

Each Worker instance reuses a validated index only within the current 15-second GitHub URL slot. The next slot requires a fresh read, including after a withdrawal. A failed refresh never extends the slot. Up to ten verified manifests can be reused by digest after checking index membership, version and source revision. The index retry requests the same branch through its explicit Git ref.

The edge cache stores immutable manifests, Web catalogs, Web files and complete desktop feeds by SHA-256 for up to one day. Both Workers verify each cached object against its authorized digest before use. A cache miss or damaged copy requires a fresh verified read. A withdrawal makes the old manifest ineligible as soon as the index changes. Installer downloads and partial responses still stream through the proxy.

Both Workers retry a GitHub read after 250 ms if the connection fails or a 502, 503 or 504 response has no `Retry-After` header or specifies zero seconds. If both raw index paths fail this way, the Worker waits another 250 ms and requests the same file from the GitHub Contents API on `main` in the same slot. This last read is anonymous and subject to API limits. It must pass the same index checks. Assets get only one retry. A positive or unrecognized backoff, unexpected redirect or invalid content stops recovery.

The Nightly and stable/beta public probes retry transient GET failures at most twice per read and three times across the probe. They respect server delays up to 60 seconds. A longer or unrecognized delay fails the probe. Retries preserve the original byte range and redirect policy. They never repeat a distribution step.

Both Workers read the [Nightly distribution repository](https://github.com/ramulus-ai/nightly) without credentials. No R2 or additional Cloudflare write token is required. The publisher reads back each draft asset and checks SHA-256 before publishing an immutable prerelease. It then updates `nightly/index.json` on main using the previous blob SHA as a precondition. The tag belongs to the distribution repository. The manifest and release notes identify the source revision.

- `/nightly/` redirects browser navigation to the same website page. Non-browser probes and `?view=basic` keep the server-rendered download list. The manifest and three update feeds resolve to the current verified build.
- `/nightly/builds/<version>/<file>` supports GET, HEAD and single byte ranges. The Worker handles GitHub redirects internally. Clients keep checking origin, digests and signatures.
- Allow for brief cache propagation after rollback. Switching the index leaves direct GitHub downloads accessible until cleanup. Assess removal of the affected release separately for serious incidents.

## Deploy

1. Create a Cloudflare KV namespace (`wrangler kv namespace create RELEASES_KV`) and paste its ID into `wrangler.toml`.
2. Seed `channels.json` in a new namespace from a reviewed snapshot of both channels. The writer stops on missing or unreadable state. Deploy with `wrangler deploy`.
3. Add `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_RELEASES_KV_NAMESPACE_ID`, and a KV read/write `CLOUDFLARE_API_TOKEN` to the GitHub `release` environment so `.github/workflows/post-release.yml` updates `channels.json` automatically on every published release.

After approval, configure the [separate Web Worker](wrangler.nightly-web.toml) on `nightly.ramulus.app`. Deploy the Cloud API migration for the independent vault and the exact Nightly OAuth callbacks first. Keep the production and beta Workers unchanged. The Web Worker checks the current release index, manifest digest, `web-assets.json` and the SHA-256 of each range read from `web.tar`. It never extracts the archive. Entry pages are uncached. Only hashed assets can use a retained release. Missing release data yields HTTP 503. Unknown paths yield 404.

Run `node scripts/release-nightly-probe.mjs <version> <sha> <manifest-sha256>` from the repository root after a pointer change. It needs no write credentials. It checks all three update feeds, a ranged GET and ETag for every listed object, the hosted PWA identity, invitation and callback routes and an entry chunk. Check the current pointer before withdrawing a failed build. A probe failure cannot authorize changing a newer release.

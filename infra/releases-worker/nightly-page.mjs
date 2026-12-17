// One server-rendered document. All links pin the build that was displayed.
import { assetUrl } from "./nightly.mjs";
import { hostedNightlyOrigin } from "./nightly-web-assets.mjs";

const escape = (value) =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const labels = {
  "darwin-arm64": "macOS · Apple Silicon",
  "darwin-x64": "macOS · Intel",
  "win32-x64": "Windows · x64",
  "linux-x64-gnu": "Linux · x64",
  "linux-arm64-gnu": "Linux · ARM64",
  android: "Android",
};

export function downloadPage(build, chinese) {
  const t = (en, zh) => (chinese ? zh : en);
  const lang = t("en", "zh-CN");
  const group = (kind, title) => {
    const items = build.assets.filter((a) => a.kind === kind && !a.name.endsWith(".zip"));
    if (!items.length) return "";
    const rows = items
      .map((asset) => {
        const size = new Intl.NumberFormat(lang, { style: "unit", unit: "megabyte", maximumFractionDigits: 1 }).format(
          asset.size / 1e6,
        );
        const extension = asset.name.endsWith(".tar.gz") ? "tar.gz" : asset.name.split(".").at(-1);
        const note =
          asset.signing === "unsigned"
            ? t(" · Unsigned", " · 未签名")
            : asset.signing === "signed"
              ? t(" · Signed", " · 已签名")
              : "";
        return `<li><div><strong>${labels[asset.target]}</strong><span>${size}${note}</span></div><a href="${asset.url}">${t("Download", "下载")} .${extension}</a></li>`;
      })
      .join("");
    return `<h2>${title}</h2><ul>${rows}</ul>`;
  };
  const base = build && assetUrl(build.version, "manifest.json").replace(/manifest\.json$/, "");
  return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ramulus Nightly</title><style>
:root{color-scheme:light dark;--paper:light-dark(#faf8f3,#191922);--card:light-dark(#fffefa,#242431);--ink:light-dark(#262539,#f6f4ee);--sub:light-dark(#625e70,#bdbaca);--line:light-dark(#e8e4dd,#3e3c50);--indigo:light-dark(#5046ae,#c4bcff)}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 system-ui,sans-serif}main{max-width:660px;margin:auto;padding:24px clamp(18px,5vw,48px) 56px}nav,li,header,footer{display:flex;align-items:center;gap:12px;flex-wrap:wrap}nav,li{justify-content:space-between}a{color:var(--indigo);text-underline-offset:4px}header{margin-top:44px;gap:18px}header div{min-width:0}img{width:clamp(54px,12vw,86px);height:auto}h1{font-size:clamp(22px,5vw,34px);letter-spacing:-.04em;line-height:1.2;margin:0 0 6px}h2{font-size:20px;margin:32px 0 12px}p{overflow-wrap:anywhere}ul{list-style:none;padding:0 20px;margin:0;border:1px solid var(--line);border-radius:26px;background:var(--card)}li{padding:16px 0}li+li{border-top:1px solid var(--line)}li a{font-size:14px;font-weight:600;border:1px solid var(--line);padding:9px 15px;text-decoration:none;border-radius:999px}li a:hover{border-color:currentColor}span,small{display:block;color:var(--sub);font-size:14px}footer{margin-top:32px;font-size:14px;gap:12px 22px}code{font-size:.95em}
@media(max-width:480px){ul{padding:0 14px}li{display:grid;grid-template-columns:minmax(0,1fr) max-content;gap:8px}li a{padding-inline:12px}li strong{font-size:15px}li span{font-size:13px}}
</style></head><body><main>
<nav><a href="https://ramulus.dev/">Ramulus</a><a href="?lang=${t("zh-CN", "en")}">${t("简体中文", "English")}</a></nav>
<header>${build ? `<img width="86" height="86" alt="" src="${base}ramulus-app-nightly.png">` : ""}<div><h1>Ramulus Nightly</h1>${build ? `<code>${build.version}</code>` : ""}</div></header>
${
  build
    ? `<p>${escape(build.summary)}</p><small>${new Intl.DateTimeFormat(lang, { dateStyle: "medium", timeStyle: "short", timeZone: "Asia/Singapore" }).format(new Date(build.builtAt))} SGT · <a href="https://github.com/ramulus-ai/ramulus/commit/${build.sha}">${build.sha.slice(0, 12)}</a></small>
<p>${t("Nightly is a test build. It installs alongside Ramulus and keeps its own data. Connecting an existing Host affects live projects.", "Nightly 是测试版，可与 Ramulus 同时安装，数据独立保存。连接已有 Host 后，操作会直接影响真实项目。")}</p>
${build.hostedWeb ? `<p><a href="${hostedNightlyOrigin}/">${t("Open Ramulus Nightly on the web", "在浏览器中打开 Ramulus Nightly")}</a></p>` : ""}
${group("desktop", t("Desktop", "桌面端"))}${group("host", t("Standalone Host", "独立 Host"))}${group("android", "Android")}
<footer><a href="${base}SHA256SUMS">SHA-256</a><a href="${base}manifest.json">${t("Build manifest", "构建清单")}</a><a href="${base}provenance.json">${t("Build history", "构建来源")}</a><a href="${base}THIRD_PARTY_NOTICES.md">${t("Notices", "第三方声明")}</a><a href="${base}Ramulus-computer-source.tar.gz">${t("Linux driver source", "Linux 驱动源码")}</a></footer>`
    : `<p>${t("No Nightly build is available yet. You can still download Ramulus.", "暂无可下载的 Nightly 构建。你仍可下载 Ramulus。")}</p><a href="https://ramulus.dev/download/">${t("Download Ramulus", "下载 Ramulus")}</a>`
}
</main></body></html>`;
}

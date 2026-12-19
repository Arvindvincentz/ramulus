// Zero-Knowledge Encrypted Public Share Viewer (`https://ramulus.app/s/<id>#k=<key>`).
// Decryption happens strictly in browser memory using the AES-256-GCM key in the URL `#k=` fragment,
// which browsers never transmit to any server. Pure React Markdown renderer (zero `dangerouslySetInnerHTML`).
import { createCloudClient, decryptShareSnapshot, type EncryptedShareDocument } from "@ramulus/client";
import { RAMULUS_URLS, ramulusSiteUrl } from "@ramulus/core";
import { type CSSProperties, type ReactNode, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";

type ShareTheme = "light" | "dark";

interface ShareStrings {
  badge: string;
  copy: string;
  copied: string;
  download: string;
  openApp: string;
  rendered: string;
  raw: string;
  decrypting: string;
  errorTitle: string;
  missingKey: string;
  decryptFailed: string;
  expiresPrefix: string;
  zeroKnowledgeMeta: string;
  footerNote: string;
  website: string;
  websiteDesc: string;
  docs: string;
  docsDesc: string;
  cloud: string;
  cloudDesc: string;
  security: string;
  securityDesc: string;
  privacy: string;
  privacyDesc: string;
  github: string;
  githubDesc: string;
  toggleDark: string;
  toggleLight: string;
  copyCode: string;
  copiedCode: string;
}

const STRINGS_EN: ShareStrings = {
  badge: "Zero-Knowledge E2EE Share",
  copy: "Copy",
  copied: "Copied",
  download: "Download .md",
  openApp: "Open Ramulus",
  rendered: "Rendered",
  raw: "Source",
  decrypting: "Decrypting snapshot locally in your browser…",
  errorTitle: "Unable to open encrypted snapshot",
  missingKey: "Missing decryption key in URL fragment (#k=...). Ask the sender for the complete share link.",
  decryptFailed: "This encrypted snapshot could not be decrypted or has expired.",
  expiresPrefix: "Expires",
  zeroKnowledgeMeta: "Decrypted locally",
  footerNote:
    "End-to-end encrypted with AES-256-GCM. The decryption key lives exclusively in your URL fragment (#k=) and is never sent to Ramulus Cloud.",
  website: "Official website",
  websiteDesc: "Product overview & desktop/mobile downloads (ramulus.dev)",
  docs: "Docs",
  docsDesc: "Setup guides, architecture & CLI reference",
  cloud: "Ramulus Cloud",
  cloudDesc: "Optional multi-device Host directory, E2EE sync & relay",
  security: "Security",
  securityDesc: "Zero-knowledge encryption & local-first security model",
  privacy: "Privacy",
  privacyDesc: "How Ramulus handles data & optional Cloud accounts",
  github: "GitHub",
  githubDesc: "Open-source repository & issue tracker",
  toggleDark: "Dark mode",
  toggleLight: "Light mode",
  copyCode: "Copy",
  copiedCode: "Copied",
};

const STRINGS_ZH: ShareStrings = {
  badge: "零知识端到端加密分享",
  copy: "复制内容",
  copied: "已复制",
  download: "下载 .md",
  openApp: "打开 Ramulus",
  rendered: "阅读视图",
  raw: "源码",
  decrypting: "正在浏览器本地解密快照…",
  errorTitle: "无法打开加密快照",
  missingKey: "链接缺少片段解密密钥（#k=...），请向分享者索取完整链接。",
  decryptFailed: "该加密快照无法解密，或已超过有效期。",
  expiresPrefix: "有效期至",
  zeroKnowledgeMeta: "已在本地解密",
  footerNote: "全程使用 AES-256-GCM 端到端加密。解密密钥仅保存在浏览器链接片段（#k=）中，绝不会发送至 Ramulus Cloud。",
  website: "Ramulus 官网",
  websiteDesc: "产品介绍与桌面端 / 移动端下载（ramulus.dev）",
  docs: "使用文档",
  docsDesc: "快速上手、架构说明与 CLI 手册",
  cloud: "Ramulus 云服务",
  cloudDesc: "可选的多设备主机发现、端到端加密同步与加密中继",
  security: "安全说明",
  securityDesc: "零知识加密与本地优先安全模型",
  privacy: "隐私政策",
  privacyDesc: "数据存储与可选云账号隐私说明",
  github: "GitHub",
  githubDesc: "开源代码仓库与问题反馈",
  toggleDark: "深色模式",
  toggleLight: "浅色模式",
  copyCode: "复制",
  copiedCode: "已复制",
};

function detectLocale(): "zh-CN" | "en" {
  if (typeof navigator !== "undefined" && navigator.language?.toLowerCase().startsWith("zh")) {
    return "zh-CN";
  }
  return "en";
}

function detectStrings(): ShareStrings {
  return detectLocale() === "zh-CN" ? STRINGS_ZH : STRINGS_EN;
}

function ShareLinkIcon({ d }: { d: string }) {
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flex: "none" }}
    >
      <path d={d} />
    </svg>
  );
}

function detectInitialTheme(): ShareTheme {
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches) {
    return "dark";
  }
  return "light";
}

function extractFragmentKey(): string | null {
  if (typeof location === "undefined") return null;
  const raw = location.hash.replace(/^#/, "");
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const k = params.get("k")?.trim();
  if (k) return k;
  return /^[A-Za-z0-9_-]{32,64}$/.test(raw) ? raw : null;
}

function safeHref(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
}

interface Palette {
  bg: string;
  surface: string;
  inset: string;
  codeBg: string;
  border: string;
  text: string;
  secondary: string;
  accent: string;
  accentSoft: string;
  accentBorder: string;
  shadow: string;
}

const PALETTES: Record<ShareTheme, Palette> = {
  light: {
    bg: "#f4f5f1",
    surface: "#ffffff",
    inset: "#f2f5f2",
    codeBg: "#eef2ee",
    border: "#dce3de",
    text: "#17201c",
    secondary: "#54635c",
    accent: "#1f5d47",
    accentSoft: "rgba(31, 93, 71, 0.10)",
    accentBorder: "rgba(31, 93, 71, 0.26)",
    shadow: "0 12px 34px rgba(23, 32, 28, 0.06)",
  },
  dark: {
    bg: "#111513",
    surface: "#181e1b",
    inset: "#131815",
    codeBg: "#111614",
    border: "#28322d",
    text: "#edf2ee",
    secondary: "#9aa9a1",
    accent: "#59b892",
    accentSoft: "rgba(89, 184, 146, 0.14)",
    accentBorder: "rgba(89, 184, 146, 0.30)",
    shadow: "0 16px 40px rgba(0, 0, 0, 0.35)",
  },
};

function renderInline(text: string, palette: Palette, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\n]+\*|\[[^\]]+\]\(([^)\s]+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null = pattern.exec(text);
  let idx = 0;
  while (match !== null) {
    if (match.index > lastIndex) {
      out.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const k = `${keyPrefix}-${idx++}`;
    if (token.startsWith("`") && token.endsWith("`")) {
      out.push(
        <code
          key={k}
          style={{
            padding: "1px 6px",
            borderRadius: 7,
            background: palette.codeBg,
            border: `1px solid ${palette.border}`,
            fontSize: "0.9em",
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
          }}
        >
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("**") && token.endsWith("**")) {
      out.push(<strong key={k}>{renderInline(token.slice(2, -2), palette, k)}</strong>);
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      out.push(<del key={k}>{renderInline(token.slice(2, -2), palette, k)}</del>);
    } else if (token.startsWith("*") && token.endsWith("*")) {
      out.push(<em key={k}>{renderInline(token.slice(1, -1), palette, k)}</em>);
    } else if (token.startsWith("[")) {
      const split = token.indexOf("](");
      const label = token.slice(1, split);
      const url = safeHref(match[2] ?? "");
      if (url) {
        out.push(
          <a
            key={k}
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: palette.accent, textDecoration: "underline", textUnderlineOffset: 3 }}
          >
            {label}
          </a>,
        );
      } else {
        out.push(label);
      }
    }
    lastIndex = match.index + token.length;
    match = pattern.exec(text);
  }
  if (lastIndex < text.length) out.push(text.slice(lastIndex));
  return out;
}

function CodeBlock({
  code,
  lang,
  palette,
  strings,
}: {
  code: string;
  lang: string;
  palette: Palette;
  strings: ShareStrings;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div
      style={{
        borderRadius: 16,
        background: palette.codeBg,
        border: `1px solid ${palette.border}`,
        overflow: "hidden",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "7px 14px",
          borderBottom: `1px solid ${palette.border}`,
          fontSize: 11.5,
          color: palette.secondary,
        }}
      >
        <span style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontWeight: 600 }}>
          {lang || "code"}
        </span>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(code).then(() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1600);
            });
          }}
          style={{
            border: `1px solid ${palette.border}`,
            background: palette.surface,
            color: palette.text,
            borderRadius: 999,
            padding: "2px 10px",
            fontSize: 11.5,
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          {copied ? strings.copiedCode : strings.copyCode}
        </button>
      </div>
      <pre
        style={{
          margin: 0,
          padding: "14px 16px",
          overflowX: "auto",
          fontSize: 13,
          lineHeight: 1.6,
          fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
          color: palette.text,
        }}
      >
        <code>{code}</code>
      </pre>
    </div>
  );
}

function SafeMarkdownView({ content, palette, strings }: { content: string; palette: Palette; strings: ShareStrings }) {
  const blocks = useMemo(() => {
    const lines = content.replace(/\r\n?/g, "\n").split("\n");
    const nodes: ReactNode[] = [];
    let i = 0;
    let key = 0;

    while (i < lines.length) {
      const line = lines[i] ?? "";
      if (!line.trim()) {
        i += 1;
        continue;
      }

      // Fenced code block
      const fence = /^```([\w.+-]*)\s*$/.exec(line.trim());
      if (fence) {
        const lang = fence[1] ?? "";
        const buf: string[] = [];
        i += 1;
        while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
          buf.push(lines[i] ?? "");
          i += 1;
        }
        i += 1;
        nodes.push(
          <CodeBlock key={`b-${key++}`} code={buf.join("\n")} lang={lang} palette={palette} strings={strings} />,
        );
        continue;
      }

      // Heading
      const heading = /^(#{1,4})\s+(.+)$/.exec(line.trim());
      if (heading?.[1] && heading[2]) {
        const level = heading[1].length;
        const sizes = [22, 18.5, 16, 14.5];
        const k = `b-${key++}`;
        const style: CSSProperties = {
          fontSize: sizes[level - 1] ?? 15,
          fontWeight: 700,
          lineHeight: 1.35,
          margin: level === 1 ? "8px 0 0" : "6px 0 0",
          color: palette.text,
        };
        const contentNode = renderInline(heading[2], palette, k);
        if (level === 1)
          nodes.push(
            <h2 key={k} style={style}>
              {contentNode}
            </h2>,
          );
        else if (level === 2)
          nodes.push(
            <h3 key={k} style={style}>
              {contentNode}
            </h3>,
          );
        else if (level === 3)
          nodes.push(
            <h4 key={k} style={style}>
              {contentNode}
            </h4>,
          );
        else
          nodes.push(
            <h5 key={k} style={style}>
              {contentNode}
            </h5>,
          );
        i += 1;
        continue;
      }

      // Horizontal rule
      if (/^([-*_])\1{2,}\s*$/.test(line.trim())) {
        nodes.push(
          <hr key={`b-${key++}`} style={{ border: 0, borderTop: `1px solid ${palette.border}`, margin: "6px 0" }} />,
        );
        i += 1;
        continue;
      }

      // Blockquote
      if (/^\s*>\s?/.test(line)) {
        const quoteLines: string[] = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? "")) {
          quoteLines.push((lines[i] ?? "").replace(/^\s*>\s?/, ""));
          i += 1;
        }
        const k = `b-${key++}`;
        nodes.push(
          <blockquote
            key={k}
            style={{
              margin: 0,
              padding: "10px 16px",
              borderLeft: `3px solid ${palette.accent}`,
              borderRadius: "0 14px 14px 0",
              background: palette.inset,
              color: palette.secondary,
              fontSize: 14,
              lineHeight: 1.65,
            }}
          >
            {renderInline(quoteLines.join(" "), palette, k)}
          </blockquote>,
        );
        continue;
      }

      // Pipe table
      if (line.includes("|") && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1] ?? "")) {
        const parseRow = (row: string) =>
          row
            .trim()
            .replace(/^\||\|$/g, "")
            .split("|")
            .map((cell) => cell.trim());
        const headers = parseRow(line);
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim()) {
          rows.push(parseRow(lines[i] ?? ""));
          i += 1;
        }
        const k = `b-${key++}`;
        nodes.push(
          <div
            key={k}
            style={{
              overflowX: "auto",
              borderRadius: 14,
              border: `1px solid ${palette.border}`,
            }}
          >
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13.5 }}>
              <thead>
                <tr style={{ background: palette.inset }}>
                  {headers.map((h, col) => (
                    <th
                      key={`${k}-h-${h}-${String(col)}`}
                      style={{
                        textAlign: "left",
                        padding: "9px 12px",
                        borderBottom: `1px solid ${palette.border}`,
                        fontWeight: 600,
                      }}
                    >
                      {renderInline(h, palette, `${k}-h-${String(col)}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, rowPos) => {
                  const rowKey = `${k}-r-${r.join("|")}-${String(rowPos)}`;
                  return (
                    <tr key={rowKey}>
                      {headers.map((h, col) => (
                        <td
                          key={`${rowKey}-c-${h}-${String(col)}`}
                          style={{
                            padding: "8px 12px",
                            borderBottom: rowPos < rows.length - 1 ? `1px solid ${palette.border}` : "none",
                          }}
                        >
                          {renderInline(r[col] ?? "", palette, `${rowKey}-c-${String(col)}`)}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>,
        );
        continue;
      }

      // Unordered / ordered list
      const ulMatch = /^\s*[-*+]\s+(.+)$/.exec(line);
      const olMatch = /^\s*\d+\.\s+(.+)$/.exec(line);
      if (ulMatch || olMatch) {
        const ordered = Boolean(olMatch);
        const items: Array<{ id: string; text: string }> = [];
        while (i < lines.length) {
          const cur = lines[i] ?? "";
          const m = ordered ? /^\s*\d+\.\s+(.+)$/.exec(cur) : /^\s*[-*+]\s+(.+)$/.exec(cur);
          if (!m?.[1]) break;
          items.push({ id: `${i}:${m[1].slice(0, 24)}`, text: m[1] });
          i += 1;
        }
        const k = `b-${key++}`;
        const ListTag = ordered ? "ol" : "ul";
        nodes.push(
          <ListTag
            key={k}
            style={{
              margin: 0,
              paddingLeft: 22,
              display: "flex",
              flexDirection: "column",
              gap: 6,
              fontSize: 14.5,
              lineHeight: 1.65,
            }}
          >
            {items.map((item) => (
              <li key={`${k}-${item.id}`}>{renderInline(item.text, palette, `${k}-${item.id}`)}</li>
            ))}
          </ListTag>,
        );
        continue;
      }

      // Paragraph
      const para: string[] = [];
      while (
        i < lines.length &&
        (lines[i] ?? "").trim() &&
        !/^(?:```|#{1,4}\s|\s*>\s?|\s*[-*+]\s|\s*\d+\.\s|-{3,}\s*$|\*{3,}\s*$| _{3,}\s*$)/.test(lines[i] ?? "")
      ) {
        para.push(lines[i] ?? "");
        i += 1;
      }
      const k = `b-${key++}`;
      nodes.push(
        <p key={k} style={{ margin: 0, fontSize: 14.5, lineHeight: 1.72, color: palette.text }}>
          {renderInline(para.join(" "), palette, k)}
        </p>,
      );
    }

    return nodes;
  }, [content, palette, strings]);

  return <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>{blocks}</div>;
}

function ShareViewerApp({ shareId }: { shareId: string }) {
  const strings = useMemo(() => detectStrings(), []);
  const [theme, setTheme] = useState<ShareTheme>(detectInitialTheme);
  const [viewMode, setViewMode] = useState<"rendered" | "raw">("rendered");
  const [state, setState] = useState<
    | { status: "loading" }
    | { status: "error"; message: string }
    | { status: "ready"; doc: EncryptedShareDocument; expiresAt: number }
  >({ status: "loading" });
  const [copied, setCopied] = useState(false);

  const palette = PALETTES[theme];

  useEffect(() => {
    const syncShareChrome = () => {
      const root = document.documentElement;
      const colorScheme = theme === "dark" ? "dark" : "only light";
      root.dataset.appearance = theme;
      root.style.colorScheme = colorScheme;
      root.style.backgroundColor = palette.bg;

      if (!document.head) return;
      const replaceMetas = (selector: string, nextMetas: HTMLMetaElement[]) => {
        const oldMetas = Array.from(document.querySelectorAll<HTMLMetaElement>(selector));
        const anchor = oldMetas.find((el) => el.parentNode === document.head) ?? null;
        for (const meta of nextMetas) {
          if (anchor && typeof document.head.insertBefore === "function") {
            document.head.insertBefore(meta, anchor);
          } else {
            document.head.appendChild(meta);
          }
        }
        for (const el of oldMetas) el.remove();
      };

      const csMeta = document.createElement("meta");
      csMeta.name = "color-scheme";
      csMeta.content = colorScheme;
      replaceMetas('meta[name="color-scheme"]', [csMeta]);

      const nextThemeMetas = ["(prefers-color-scheme: light)", "(prefers-color-scheme: dark)"].map((media) => {
        const meta = document.createElement("meta");
        meta.name = "theme-color";
        meta.setAttribute("media", media);
        meta.content = palette.bg;
        return meta;
      });
      replaceMetas('meta[name="theme-color"]', nextThemeMetas);
    };

    syncShareChrome();
    const mq = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
    const onSchemeChange = () => syncShareChrome();
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") syncShareChrome();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) syncShareChrome();
    };
    mq?.addEventListener?.("change", onSchemeChange);
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      mq?.removeEventListener?.("change", onSchemeChange);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [theme, palette.bg]);

  useEffect(() => {
    let currentKey: string | null | undefined;
    let controller: AbortController | undefined;
    const load = async () => {
      const fragmentKey = extractFragmentKey();
      if (fragmentKey === currentKey) return;
      currentKey = fragmentKey;
      controller?.abort();
      setCopied(false);
      if (!fragmentKey) {
        setState({ status: "error", message: strings.missingKey });
        return;
      }
      setState({ status: "loading" });
      controller = new AbortController();
      const { signal } = controller;
      try {
        const env = await createCloudClient().getEncryptedShare(shareId, signal);
        if (signal.aborted) return;
        const doc = await decryptShareSnapshot(env.kind, env.ciphertext, env.iv, fragmentKey);
        if (signal.aborted) return;
        setState({ status: "ready", doc, expiresAt: env.expiresAt });
      } catch (err) {
        if (signal.aborted) return;
        setState({
          status: "error",
          message: err instanceof Error ? err.message : strings.decryptFailed,
        });
      }
    };
    window.addEventListener("hashchange", load);
    void load();
    return () => {
      controller?.abort();
      window.removeEventListener("hashchange", load);
    };
  }, [shareId, strings]);

  const handleCopy = () => {
    if (state.status !== "ready") return;
    void navigator.clipboard?.writeText(state.doc.content).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    });
  };

  const handleDownload = () => {
    if (state.status !== "ready") return;
    const slug =
      state.doc.title
        .toLowerCase()
        .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 48) || "ramulus-snapshot";
    const blob = new Blob([`# ${state.doc.title}\n\n${state.doc.content}\n`], {
      type: "text/markdown;charset=utf-8",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${slug}.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const pillBtn: CSSProperties = {
    border: `1px solid ${palette.border}`,
    background: palette.surface,
    color: palette.text,
    borderRadius: 999,
    padding: "7px 14px",
    fontSize: 13,
    fontWeight: 600,
    cursor: "pointer",
    textDecoration: "none",
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
  };

  return (
    <div
      data-share-theme={theme}
      style={{
        minHeight: "100dvh",
        background: palette.bg,
        color: palette.text,
        padding:
          "max(24px, calc(16px + env(safe-area-inset-top, 0px))) max(16px, env(safe-area-inset-right, 0px)) max(48px, calc(24px + env(safe-area-inset-bottom, 0px))) max(16px, env(safe-area-inset-left, 0px))",
        transition: "background 180ms ease, color 180ms ease",
        fontFamily:
          "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'PingFang SC', 'Hiragino Sans GB', sans-serif",
      }}
    >
      <div style={{ maxWidth: 840, margin: "0 auto", display: "flex", flexDirection: "column", gap: 16 }}>
        <header
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
          }}
        >
          <a
            href="/"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 10,
              textDecoration: "none",
              color: "inherit",
              fontWeight: 700,
              fontSize: 15,
            }}
          >
            <img src="/icon-maskable-192.png" alt="" width={28} height={28} style={{ borderRadius: 999 }} />
            <span>Ramulus</span>
            <span
              style={{
                fontSize: 11,
                fontWeight: 600,
                padding: "3px 10px",
                borderRadius: 999,
                background: palette.accentSoft,
                color: palette.accent,
                border: `1px solid ${palette.accentBorder}`,
              }}
            >
              {strings.badge}
            </span>
          </a>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={() => setTheme((prev) => (prev === "light" ? "dark" : "light"))}
              aria-label={theme === "light" ? strings.toggleDark : strings.toggleLight}
              title={theme === "light" ? strings.toggleDark : strings.toggleLight}
              style={{ ...pillBtn, padding: "7px 12px" }}
            >
              <span>{theme === "light" ? "☾" : "☀"}</span>
            </button>
            {state.status === "ready" ? (
              <>
                <button type="button" onClick={handleCopy} style={pillBtn}>
                  {copied ? strings.copied : strings.copy}
                </button>
                <button type="button" onClick={handleDownload} style={pillBtn}>
                  {strings.download}
                </button>
              </>
            ) : null}
            <a
              href="/"
              style={{
                ...pillBtn,
                border: "none",
                background: palette.accent,
                color: theme === "dark" ? "#0d1a14" : "#ffffff",
                padding: "8px 16px",
              }}
            >
              {strings.openApp}
            </a>
          </div>
        </header>

        <main
          style={{
            background: palette.surface,
            border: `1px solid ${palette.border}`,
            borderRadius: 24,
            padding: "26px 28px",
            boxShadow: palette.shadow,
          }}
        >
          {state.status === "loading" ? (
            <div style={{ padding: "40px 0", textAlign: "center", color: palette.secondary, fontSize: 14 }}>
              {strings.decrypting}
            </div>
          ) : state.status === "error" ? (
            <div style={{ padding: "24px 0", display: "flex", flexDirection: "column", gap: 8 }}>
              <h1 style={{ margin: 0, fontSize: 20 }}>{strings.errorTitle}</h1>
              <p style={{ margin: 0, fontSize: 14, color: palette.secondary, lineHeight: 1.65 }}>{state.message}</p>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  justifyContent: "space-between",
                  gap: 12,
                  flexWrap: "wrap",
                  paddingBottom: 16,
                  borderBottom: `1px solid ${palette.border}`,
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 6, minWidth: 0, flex: "1 1 280px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <span
                      style={{
                        fontSize: 11,
                        fontWeight: 600,
                        textTransform: "uppercase",
                        letterSpacing: "0.05em",
                        padding: "2px 10px",
                        borderRadius: 999,
                        background: palette.inset,
                        color: palette.secondary,
                        border: `1px solid ${palette.border}`,
                      }}
                    >
                      {state.doc.kind}
                    </span>
                    <span style={{ fontSize: 12, color: palette.secondary }}>
                      {new Date(state.doc.createdAt).toLocaleString()} · {strings.zeroKnowledgeMeta} ·{" "}
                      {strings.expiresPrefix} {new Date(state.expiresAt).toLocaleDateString()}
                    </span>
                  </div>
                  <h1 style={{ margin: 0, fontSize: 23, lineHeight: 1.3, color: palette.text }}>{state.doc.title}</h1>
                  {state.doc.subtitle ? (
                    <p style={{ margin: 0, fontSize: 14, color: palette.secondary }}>{state.doc.subtitle}</p>
                  ) : null}
                </div>

                <div
                  role="tablist"
                  style={{
                    display: "inline-flex",
                    padding: 3,
                    borderRadius: 999,
                    background: palette.inset,
                    border: `1px solid ${palette.border}`,
                    gap: 2,
                  }}
                >
                  {(["rendered", "raw"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      role="tab"
                      aria-selected={viewMode === mode}
                      onClick={() => setViewMode(mode)}
                      style={{
                        border: "none",
                        borderRadius: 999,
                        padding: "5px 12px",
                        fontSize: 12,
                        fontWeight: 600,
                        cursor: "pointer",
                        background: viewMode === mode ? palette.surface : "transparent",
                        color: viewMode === mode ? palette.text : palette.secondary,
                        boxShadow: viewMode === mode ? "0 1px 4px rgba(0,0,0,0.08)" : "none",
                      }}
                    >
                      {mode === "rendered" ? strings.rendered : strings.raw}
                    </button>
                  ))}
                </div>
              </div>

              {viewMode === "raw" ? (
                <pre
                  style={{
                    margin: 0,
                    padding: "18px 20px",
                    borderRadius: 16,
                    background: palette.codeBg,
                    border: `1px solid ${palette.border}`,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    fontSize: 13.5,
                    lineHeight: 1.65,
                    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                    color: palette.text,
                    overflowX: "auto",
                  }}
                >
                  {state.doc.content}
                </pre>
              ) : (
                <SafeMarkdownView content={state.doc.content} palette={palette} strings={strings} />
              )}
            </div>
          )}
        </main>

        <footer
          style={{
            fontSize: 12,
            color: palette.secondary,
            textAlign: "center",
            lineHeight: 1.7,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 10,
          }}
        >
          <span>{strings.footerNote}</span>
          <nav
            aria-label="Ramulus official links"
            style={{ display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 8 }}
          >
            {(() => {
              const loc = detectLocale();
              const linkPill: CSSProperties = {
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                padding: "4px 11px",
                borderRadius: 999,
                border: `1px solid ${palette.border}`,
                background: palette.surface,
                color: palette.secondary,
                textDecoration: "none",
                fontSize: 12,
                fontWeight: 500,
              };
              const links = [
                {
                  href: ramulusSiteUrl("/", loc),
                  label: strings.website,
                  title: strings.websiteDesc,
                  d: "M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20",
                },
                {
                  href: ramulusSiteUrl("/docs/", loc),
                  label: strings.docs,
                  title: strings.docsDesc,
                  d: "M2 4h6a4 4 0 0 1 4 4v13a3 3 0 0 0-3-3H2zM22 4h-6a4 4 0 0 0-4 4v13a3 3 0 0 1 3-3h7z",
                },
                {
                  href: ramulusSiteUrl("/cloud/", loc),
                  label: strings.cloud,
                  title: strings.cloudDesc,
                  d: "M12 3l1.9 5.8L20 11l-6.1 2.2L12 19l-1.9-5.8L4 11l6.1-2.2z",
                },
                {
                  href: ramulusSiteUrl("/security/", loc),
                  label: strings.security,
                  title: strings.securityDesc,
                  d: "M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10zM12 8v5M12 17h.01",
                },
                {
                  href: ramulusSiteUrl("/privacy/", loc),
                  label: strings.privacy,
                  title: strings.privacyDesc,
                  d: "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2zM7 11V7a5 5 0 0 1 10 0v4M12 15.5v2",
                },
                {
                  href: RAMULUS_URLS.github,
                  label: strings.github,
                  title: strings.githubDesc,
                  d: "M16 18l6-6-6-6M8 6l-6 6 6 6",
                },
              ];
              return links.map((item) => (
                <a
                  key={item.href}
                  href={item.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  title={item.title}
                  style={linkPill}
                >
                  <ShareLinkIcon d={item.d} />
                  <span>{item.label}</span>
                </a>
              ));
            })()}
          </nav>
        </footer>
      </div>
    </div>
  );
}

export function mountShareViewer(root: HTMLElement, shareId: string): () => void {
  const viewer = createRoot(root);
  viewer.render(<ShareViewerApp key={shareId} shareId={shareId} />);
  return () => viewer.unmount();
}

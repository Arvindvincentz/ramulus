import type { Locale } from "@ramulus/i18n/locales";

const styles = `
.notes{--script-size:24px;width:100vw;height:100vh;display:grid;grid-template-rows:36px minmax(0,1fr) 40px;gap:7px;padding:8px 11px 10px;
  color:var(--p-text);background:var(--sheen),var(--wash);border:1px solid var(--edge);box-shadow:inset 0 1px 0 var(--rim);border-radius:var(--radius-card);-webkit-app-region:drag}
.notes :is(header,footer,.stepper){display:flex;gap:5px;align-items:center}
.notes header{padding-left:7px;gap:9px}
.notes header>svg{color:var(--p-accent)}
.notes button{min-height:30px;height:30px;width:30px;padding:0;flex:none;border-radius:var(--radius-round);color:var(--ink)}
.notes button svg{width:17px;height:17px}
.notes header [role=status]{color:var(--p-secondary);font-size:12px;flex:1;text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.notes[data-playing=true] [role=status]{color:var(--p-accent)}
.notes .editor{position:relative;min-height:0;display:flex}
.notes textarea{appearance:none;resize:none;width:100%;height:100%;border:1px solid transparent;outline:none;
  border-radius:var(--radius-nav);background:color-mix(in srgb,var(--p-raised) 68%,transparent);
  color:var(--p-text);caret-color:var(--p-accent);padding:10px 18px 108px;font:500 var(--script-size)/1.5 system-ui;overflow-wrap:anywhere;
  -webkit-app-region:no-drag;user-select:text;scrollbar-width:thin;scrollbar-color:var(--edge) transparent}
.notes textarea:focus-visible{border-color:var(--p-accent)}
.notes textarea::placeholder{font-size:18px;font-weight:400;color:var(--p-secondary)}
.notes[data-mirror=true] textarea{transform:scaleX(-1)}
.notes[data-playing=true] textarea{cursor:pointer;caret-color:transparent;mask-image:linear-gradient(transparent,#000 8%,#000 77%,transparent)}
.notes[data-playing=true] .editor:after{content:"";position:absolute;top:14px;left:6px;width:3px;height:var(--script-size);border-radius:var(--radius-pill);background:var(--p-accent);pointer-events:none}
.notes footer{gap:7px;justify-content:space-between}
.notes button[data-action=play]{background:var(--p-button);color:var(--p-button-text);width:auto;min-width:78px;height:36px;padding:0 13px;border-radius:var(--radius-pill);font-weight:600}
.notes button[data-action=play]:hover:not(:disabled){filter:brightness(1.1)}
.notes button[aria-pressed=true]{background:var(--p-selection);color:var(--p-accent)}
.notes .stepper{border-radius:var(--radius-pill);padding:2px;background:var(--hover);gap:3px}
.notes .stepper button:not(:disabled):hover{background:var(--p-raised)}
.notes output{display:flex;align-items:center;gap:4px;text-align:center;justify-content:center;min-width:51px;font-variant-numeric:tabular-nums}
.notes output svg{width:15px;height:15px;color:var(--p-secondary)}
.notes .stepper button svg{width:15px;height:15px}
.notes [data-action=dismiss]{margin-left:2px}
.notes[data-playing=true] .idle,.notes:not([data-playing=true]) .running{display:none}
.notes .idle,.notes .running{display:inline-flex;align-items:center;gap:5px}
:root[data-solid=true] .notes{background:var(--p-surface)}
@media(prefers-reduced-transparency:reduce){.notes{background:var(--p-surface)}}
@media(max-width:450px){.notes footer{gap:3px}.notes .stepper{gap:0}.notes output svg{display:none}.notes button[data-action=play]{min-width:36px;padding:0 9px}.notes .caption{display:none}}
`;

export function prompterDocument(
  locale: Locale,
  studioCss: string,
  symbol: typeof import("./studio-picker.ts").symbol,
) {
  const cn = locale.startsWith("zh");
  const l = cn
    ? {
        title: "提词器",
        placeholder: "在这里输入或粘贴讲稿…",
        script: "讲稿",
        play: "播放",
        pause: "暂停",
        restart: "回到开头",
        slower: "减速",
        faster: "加速",
        smaller: "减小字号",
        larger: "增大字号",
        mirror: "水平镜像",
        dismiss: "隐藏提词器",
        speed: "滚动速度",
        size: "字号",
        ready: "仅在本机保留",
        playing: "滚动中",
        paused: "已暂停",
        finished: "已读完",
        limit: "已达 4000 字符上限",
        rate: "像素/秒",
      }
    : {
        title: "Teleprompter",
        placeholder: "Type or paste your script here…",
        script: "Script",
        play: "Play",
        pause: "Pause",
        restart: "Back to start",
        slower: "Slow down",
        faster: "Speed up",
        smaller: "Decrease font size",
        larger: "Increase font size",
        mirror: "Mirror horizontally",
        dismiss: "Hide teleprompter",
        speed: "Scroll speed",
        size: "Font size",
        ready: "On this Mac only",
        playing: "Scrolling",
        paused: "Paused",
        finished: "Finished",
        limit: "4,000 character limit",
        rate: "px/s",
      };
  const button = (
    action: "restart" | "slower" | "faster" | "smaller" | "larger" | "mirror" | "dismiss",
    icon: Parameters<typeof symbol>[0],
  ) =>
    `<button type="button" data-action="${action}" title="${l[action]}" aria-label="${l[action]}"${action === "mirror" ? ' aria-pressed="false"' : ""}>${symbol(icon)}</button>`;
  return `<!doctype html><html data-appearance="dark" lang="${cn ? "zh-CN" : "en"}">
  <meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>Ramulus · ${l.title}</title><style>${studioCss}${styles}</style>
  <body><main class="notes">
    <header>${symbol("article")}<strong>${l.title}</strong>
      <span role="status" data-ready="${l.ready}" data-playing="${l.playing}" data-paused="${l.paused}" data-finished="${l.finished}" data-limit="${l.limit}">${l.ready}</span>
      ${button("dismiss", "x")}
    </header>
    <div class="editor"><textarea aria-label="${l.script}" placeholder="${l.placeholder}" maxlength="4000" autocomplete="off" spellcheck="false" autocorrect="off" autocapitalize="off"></textarea></div>
    <footer>
      ${button("restart", "rotateCcw")}
      <button type="button" data-action="play" aria-label="${l.play}" data-play="${l.play}" data-pause="${l.pause}" disabled>
        <span class="idle">${symbol("play")}<span class="caption">${l.play}</span></span>
        <span class="running">${symbol("pause")}<span class="caption">${l.pause}</span></span>
      </button>
      <div class="stepper" role="group" aria-label="${l.speed}">${button("slower", "minus")}<output><span id="speed">32</span>${l.rate}</output>${button("faster", "plus")}</div>
      <div class="stepper" role="group" aria-label="${l.size}">${button("smaller", "minus")}<output>${symbol("type")}<span id="size">24</span></output>${button("larger", "plus")}</div>
      ${button("mirror", "compare")}
    </footer>
  </main></body></html>`;
}

// Zero-dependency Desktop renderer boot shell.
// Runs before the shared Workbench module graph loads so module/preload/IPC failures
// always surface an actionable error state instead of stalling on static HTML.
import type { LocalHostConnection } from "@ramulus/host-service";
import type { RamulusDesktopBridge } from "../preload/index.ts";
import { DEFAULT_WINDOW_GLASS } from "../shared/floating-theme.ts";

export interface DesktopBootstrapArgs {
  root: HTMLElement;
  bridge: RamulusDesktopBridge;
  connection: LocalHostConnection;
  savedBindings: string | null;
  storageError: unknown;
}

export interface DesktopBootstrapModule {
  startDesktopWorkbench(args: DesktopBootstrapArgs): void;
}

type BootLocale = "zh-CN" | "zh-TW" | "en" | "ja" | "ko" | "es" | "fr" | "de" | "pt-BR" | "ru";

const VALID_BOOT_LOCALES = new Set<string>(["zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt-BR", "ru"]);

function negotiateBootLocale(tags: readonly string[]): BootLocale {
  for (const tag of tags) {
    const low = String(tag || "")
      .split(/[.@]/, 1)[0]
      ?.replace(/_/g, "-")
      .toLowerCase();
    if (!low) continue;
    const parts = low.split("-");
    const p0 = parts[0];
    if (p0 === "zh") {
      return parts.includes("hant") || parts.includes("tw") || parts.includes("hk") || parts.includes("mo")
        ? "zh-TW"
        : "zh-CN";
    }
    if (p0 === "en") return "en";
    if (p0 === "ja" || p0 === "jp") return "ja";
    if (p0 === "ko" || p0 === "kr") return "ko";
    if (p0 === "es") return "es";
    if (p0 === "fr") return "fr";
    if (p0 === "de") return "de";
    if (p0 === "pt") return "pt-BR";
    if (p0 === "ru") return "ru";
  }
  return "en";
}

interface BootCopy {
  starting: string;
  slow: string;
  reload: string;
  bridgeMissing: string;
  bridgeMissingDetail: string;
  moduleFailed: string;
  ipcFailed: string;
  mountFailed: string;
  hostTimeout: string;
  bindingsTimeout: string;
}

const COPY: Record<BootLocale, BootCopy> = {
  "zh-CN": {
    starting: "正在启动 Ramulus…",
    slow: "仍在启动工作台…",
    reload: "重新加载",
    bridgeMissing: "桌面桥接未初始化，无法启动工作台。",
    bridgeMissingDetail: "未检测到 window.ramulusDesktop（preload 脚本未注入或在普通浏览器中打开）。",
    moduleFailed: "加载工作台模块失败，请重新加载。",
    ipcFailed: "桌面主进程未响应，请重新加载或重启客户端。",
    mountFailed: "初始化工作台时发生错误。",
    hostTimeout: "读取本机 Host 配置超时",
    bindingsTimeout: "读取远程 Host 凭据超时",
  },
  "zh-TW": {
    starting: "正在啟動 Ramulus…",
    slow: "仍在啟動工作台…",
    reload: "重新載入",
    bridgeMissing: "桌面橋接未初始化，無法啟動工作台。",
    bridgeMissingDetail: "未偵測到 window.ramulusDesktop（preload 指令碼未注入或在一般瀏覽器中開啟）。",
    moduleFailed: "載入工作台模組失敗，請重新載入。",
    ipcFailed: "桌面主程序沒有回應，請重新載入或重新啟動用戶端。",
    mountFailed: "初始化工作台時發生錯誤。",
    hostTimeout: "讀取本機 Host 設定逾時",
    bindingsTimeout: "讀取遠端 Host 憑證逾時",
  },
  en: {
    starting: "Starting Ramulus…",
    slow: "Still starting the Workbench…",
    reload: "Reload",
    bridgeMissing: "Desktop bridge is unavailable.",
    bridgeMissingDetail: "window.ramulusDesktop was not injected by preload.",
    moduleFailed: "Failed to load Workbench modules. Please reload.",
    ipcFailed: "Desktop main process did not respond. Please reload or restart.",
    mountFailed: "An error occurred while mounting the Workbench.",
    hostTimeout: "Timed out reading local Host configuration",
    bindingsTimeout: "Timed out loading saved Host bindings",
  },
  ja: {
    starting: "Ramulus を起動しています…",
    slow: "ワークベンチを起動しています…",
    reload: "再読み込み",
    bridgeMissing: "デスクトップブリッジが利用できません。",
    bridgeMissingDetail: "preload によって window.ramulusDesktop が注入されていません。",
    moduleFailed: "ワークベンチモジュールの読み込みに失敗しました。再読み込みしてください。",
    ipcFailed: "デスクトップのメインプロセスが応答しません。再読み込みまたは再起動してください。",
    mountFailed: "ワークベンチの初期化中にエラーが発生しました。",
    hostTimeout: "ローカル Host 設定の読み込みがタイムアウトしました",
    bindingsTimeout: "保存済み Host 認証情報の読み込みがタイムアウトしました",
  },
  ko: {
    starting: "Ramulus를 시작하는 중…",
    slow: "워크벤치를 시작하는 중…",
    reload: "다시 불러오기",
    bridgeMissing: "데스크톱 브리지를 사용할 수 없습니다.",
    bridgeMissingDetail: "preload에서 window.ramulusDesktop이 주입되지 않았습니다.",
    moduleFailed: "워크벤치 모듈을 불러오지 못했습니다. 다시 불러오세요.",
    ipcFailed: "데스크톱 메인 프로세스가 응답하지 않습니다. 다시 불러오거나 앱을 재시작하세요.",
    mountFailed: "워크벤치를 초기화하는 중 오류가 발생했습니다.",
    hostTimeout: "로컬 Host 구성을 읽는 중 시간이 초과되었습니다",
    bindingsTimeout: "저장된 Host 바인딩을 불러오는 중 시간이 초과되었습니다",
  },
  es: {
    starting: "Iniciando Ramulus…",
    slow: "Aún iniciando el entorno…",
    reload: "Recargar",
    bridgeMissing: "El puente de escritorio no está disponible.",
    bridgeMissingDetail: "preload no inyectó window.ramulusDesktop.",
    moduleFailed: "No se pudieron cargar los módulos. Recarga la ventana.",
    ipcFailed: "El proceso principal no respondió. Recarga o reinicia la aplicación.",
    mountFailed: "Ocurrió un error al iniciar el entorno de trabajo.",
    hostTimeout: "Tiempo agotado al leer la configuración del Host local",
    bindingsTimeout: "Tiempo agotado al cargar los Hosts guardados",
  },
  fr: {
    starting: "Démarrage de Ramulus…",
    slow: "Démarrage de l’atelier en cours…",
    reload: "Recharger",
    bridgeMissing: "Le pont bureau est indisponible.",
    bridgeMissingDetail: "window.ramulusDesktop n’a pas été injecté par preload.",
    moduleFailed: "Échec du chargement des modules. Veuillez recharger.",
    ipcFailed: "Le processus principal ne répond pas. Rechargez ou redémarrez l’application.",
    mountFailed: "Une erreur s’est produite lors du chargement de l’atelier.",
    hostTimeout: "Délai dépassé lors de la lecture du Host local",
    bindingsTimeout: "Délai dépassé lors du chargement des Hosts enregistrés",
  },
  de: {
    starting: "Ramulus wird gestartet…",
    slow: "Workbench wird noch gestartet…",
    reload: "Neu laden",
    bridgeMissing: "Die Desktop-Brücke ist nicht verfügbar.",
    bridgeMissingDetail: "window.ramulusDesktop wurde vom Preload-Skript nicht injiziert.",
    moduleFailed: "Workbench-Module konnten nicht geladen werden. Bitte neu laden.",
    ipcFailed: "Der Hauptprozess antwortet nicht. Bitte neu laden oder neu starten.",
    mountFailed: "Beim Initialisieren der Workbench ist ein Fehler aufgetreten.",
    hostTimeout: "Zeitüberschreitung beim Lesen der lokalen Host-Konfiguration",
    bindingsTimeout: "Zeitüberschreitung beim Laden gespeicherter Host-Verbindungen",
  },
  "pt-BR": {
    starting: "Iniciando o Ramulus…",
    slow: "Ainda iniciando a bancada…",
    reload: "Recarregar",
    bridgeMissing: "A ponte de desktop não está disponível.",
    bridgeMissingDetail: "window.ramulusDesktop não foi injetado pelo preload.",
    moduleFailed: "Falha ao carregar os módulos da bancada. Recarregue a janela.",
    ipcFailed: "O processo principal não respondeu. Recarregue ou reinicie o aplicativo.",
    mountFailed: "Ocorreu um erro ao inicializar a bancada.",
    hostTimeout: "Tempo esgotado ao ler a configuração do Host local",
    bindingsTimeout: "Tempo esgotado ao carregar os vínculos de Host salvos",
  },
  ru: {
    starting: "Запуск Ramulus…",
    slow: "Рабочая среда всё ещё запускается…",
    reload: "Перезагрузить",
    bridgeMissing: "Мост рабочего стола недоступен.",
    bridgeMissingDetail: "Скрипт preload не внедрил window.ramulusDesktop.",
    moduleFailed: "Не удалось загрузить модули рабочей среды. Перезагрузите окно.",
    ipcFailed: "Главный процесс не отвечает. Перезагрузите или перезапустите приложение.",
    mountFailed: "Произошла ошибка при запуске рабочей среды.",
    hostTimeout: "Истекло время ожидания конфигурации локального Host",
    bindingsTimeout: "Истекло время ожидания загрузки сохранённых Host",
  },
};

const PALETTES = new Set(["ramulus", "paper", "rose", "iris", "slate", "neutral"]);
const PALETTE_SIDEBAR_BG: Record<string, { light: string; dark: string }> = {
  ramulus: { light: "#f1f5f1", dark: "#131815" },
  paper: { light: "#f4efe6", dark: "#161310" },
  rose: { light: "#f6eff1", dark: "#171216" },
  iris: { light: "#f1eff8", dark: "#14131c" },
  slate: { light: "#eff3f8", dark: "#11161d" },
  neutral: { light: "#f4f5f7", dark: "#131418" },
};

import { sharedWindowKey, softGlass, windowPreferenceSeed, windowStorageKey } from "@ramulus/workbench-ui/windows";

const CUSTOM_THEME_BOOT_KEY = "ramulus.custom-theme.boot.v1";
const CUSTOM_THEME_STYLE_ID = "ramulus-custom-theme";

export interface BootUiElements {
  root: HTMLElement;
  shell: HTMLElement | null;
  status: HTMLElement;
  detail: HTMLElement | null;
  retry: HTMLButtonElement;
}

export interface BootWindow {
  innerWidth?: number;
  innerHeight?: number;
  ramulusDesktop?: RamulusDesktopBridge | undefined;
  localStorage?: Pick<Storage, "getItem"> | undefined;
  navigator?: { language?: string | undefined; languages?: readonly string[] | undefined } | undefined;
  matchMedia?: ((query: string) => { matches: boolean }) | undefined;
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void;
  reload: () => void;
}

export interface DesktopBootOptions {
  elements: BootUiElements;
  documentElement: HTMLElement;
  win: BootWindow;
  loadApp: (locale: BootLocale) => Promise<DesktopBootstrapModule>;
  hostTimeoutMs?: number;
  slowThresholdMs?: number;
  logError?: (...args: unknown[]) => void;
}

const DEFAULT_HOST_TIMEOUT_MS = 5_000;
const DEFAULT_SLOW_THRESHOLD_MS = 8_000;
const MAX_DETAIL_LENGTH = 260;

class BootPhaseError extends Error {
  readonly phase: "module" | "ipc" | "mount";
  override readonly cause: unknown;

  constructor(phase: "module" | "ipc" | "mount", cause: unknown) {
    super(errorDetail(cause));
    this.name = "BootPhaseError";
    this.phase = phase;
    this.cause = cause;
  }
}

function errorDetail(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message || error.name
      : typeof error === "string"
        ? error
        : error && typeof error === "object" && "message" in error && typeof error.message === "string"
          ? error.message
          : String(error);
  const compact = raw.replace(/\s+/g, " ").trim();
  if (compact.length <= MAX_DETAIL_LENGTH) return compact;
  return `${compact.slice(0, MAX_DETAIL_LENGTH - 1)}…`;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  if (timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

const TEXT_SCALES: Record<string, number> = {
  compact: 0.92,
  standard: 1,
  comfortable: 1.08,
  large: 1.16,
  xlarge: 1.25,
};

const READING_WIDTHS: Record<string, string> = {
  narrow: "680px",
  standard: "780px",
  wide: "980px",
  full: "100%",
};

const STAGE_GLASS_FOLLOW_RATIO = 0.55;
const STAGE_SCALE_MIN = 0.75;
const STAGE_SCALE_MAX = 1.5;

function applySavedBootPrefs(documentElement: HTMLElement, win: BootWindow): BootLocale {
  let theme = "neutral";
  let darkTheme: string | null = null;
  let customThemeId: string | null = null;
  let darkCustomThemeId: string | null = null;
  let appearance: "light" | "dark" | "system" = "light";
  let glass = DEFAULT_WINDOW_GLASS;
  let darkGlass = DEFAULT_WINDOW_GLASS;
  let hasGlass = false;
  let hasDarkGlass = false;
  let stageGlass: number | null = null;
  let darkStageGlass: number | null = null;
  let backdrop = "none";
  const BACKDROPS = new Set(["palette", "aurora", "dusk", "botanical", "linen", "custom", "none"]);
  let zoom = 1;
  let stageScale = 1;
  let density: "compact" | "standard" | "comfortable" = "standard";
  let readingWidth = "standard";
  let textScale = "standard";
  let fontSmoothing: "antialiased" | "auto" = "antialiased";
  let proseSize = 15;
  let proseLineHeight = 1.65;
  let monoSize = 13;
  let editorFontSize = 13;
  let editorLineHeight = 1.65;
  let codeLigatures = true;
  let savedLocale: BootLocale | undefined;

  try {
    const identity = win.ramulusDesktop?.desktop?.windows?.identity;
    const shared = identity && win.localStorage?.getItem(sharedWindowKey);
    const raw = win.localStorage?.getItem(windowStorageKey(identity?.id));
    const seed = raw
      ? undefined
      : (windowPreferenceSeed(win.localStorage, identity?.preferencesFrom) ??
        (!shared && win.ramulusDesktop?.platform === "darwin" ? softGlass : undefined));
    if (raw || shared || seed) {
      const parsed = JSON.parse(raw || "{}") as {
        state?: {
          prefs?: {
            theme?: unknown;
            darkTheme?: unknown;
            customThemeId?: unknown;
            darkCustomThemeId?: unknown;
            appearance?: unknown;
            glass?: unknown;
            darkGlass?: unknown;
            stageGlass?: unknown;
            darkStageGlass?: unknown;
            backdrop?: unknown;
            zoom?: unknown;
            stageScale?: unknown;
            textScale?: unknown;
            fontSmoothing?: unknown;
            locale?: unknown;
            typography?: {
              density?: unknown;
              readingWidth?: unknown;
              proseSize?: unknown;
              proseLineHeight?: unknown;
              monoSize?: unknown;
              codeLigatures?: unknown;
            };
            editor?: {
              fontSize?: unknown;
              lineHeight?: unknown;
            };
          };
        };
      };
      const prefs = { ...seed, ...parsed?.state?.prefs, ...(shared ? JSON.parse(shared)?.state?.prefs : {}) };
      if (typeof prefs?.theme === "string" && PALETTES.has(prefs.theme)) theme = prefs.theme;
      if (typeof prefs?.darkTheme === "string" && PALETTES.has(prefs.darkTheme)) darkTheme = prefs.darkTheme;
      if (typeof prefs?.customThemeId === "string" && prefs.customThemeId) customThemeId = prefs.customThemeId;
      if (typeof prefs?.darkCustomThemeId === "string" && prefs.darkCustomThemeId) {
        darkCustomThemeId = prefs.darkCustomThemeId;
      }
      if (prefs?.appearance === "light" || prefs?.appearance === "dark" || prefs?.appearance === "system") {
        appearance = prefs.appearance;
      }
      if (typeof prefs?.glass === "number" && Number.isFinite(prefs.glass)) {
        glass = Math.min(100, Math.max(0, Math.round(prefs.glass)));
        hasGlass = true;
      }
      if (typeof prefs?.darkGlass === "number" && Number.isFinite(prefs.darkGlass)) {
        darkGlass = Math.min(100, Math.max(0, Math.round(prefs.darkGlass)));
        hasDarkGlass = true;
      }
      if (typeof prefs?.stageGlass === "number" && Number.isFinite(prefs.stageGlass)) {
        stageGlass = Math.min(100, Math.max(0, Math.round(prefs.stageGlass)));
      }
      if (typeof prefs?.darkStageGlass === "number" && Number.isFinite(prefs.darkStageGlass)) {
        darkStageGlass = Math.min(100, Math.max(0, Math.round(prefs.darkStageGlass)));
      }
      if (typeof prefs?.backdrop === "string" && BACKDROPS.has(prefs.backdrop)) {
        backdrop = prefs.backdrop;
      }
      if (typeof prefs?.zoom === "number" && Number.isFinite(prefs.zoom)) {
        zoom = Math.max(0.5, Math.min(2.5, prefs.zoom));
      }
      if (typeof prefs?.stageScale === "number" && Number.isFinite(prefs.stageScale)) {
        stageScale = Math.round(Math.max(STAGE_SCALE_MIN, Math.min(STAGE_SCALE_MAX, prefs.stageScale)) * 100) / 100;
      }
      if (typeof prefs?.textScale === "string" && prefs.textScale in TEXT_SCALES) {
        textScale = prefs.textScale;
      }
      if (prefs?.fontSmoothing === "antialiased" || prefs?.fontSmoothing === "auto") {
        fontSmoothing = prefs.fontSmoothing;
      }
      const ty = prefs?.typography;
      if (ty?.density === "compact" || ty?.density === "standard" || ty?.density === "comfortable") {
        density = ty.density;
      }
      if (typeof ty?.readingWidth === "string" && ty.readingWidth in READING_WIDTHS) {
        readingWidth = ty.readingWidth;
      }
      if (typeof ty?.proseSize === "number" && Number.isFinite(ty.proseSize)) {
        proseSize = Math.max(13, Math.min(22, Math.round(ty.proseSize)));
      }
      if (typeof ty?.proseLineHeight === "number" && Number.isFinite(ty.proseLineHeight)) {
        proseLineHeight = Math.round(Math.max(1.45, Math.min(1.95, ty.proseLineHeight)) * 100) / 100;
      }
      if (typeof ty?.monoSize === "number" && Number.isFinite(ty.monoSize)) {
        monoSize = Math.max(11, Math.min(18, Math.round(ty.monoSize)));
      }
      if (typeof ty?.codeLigatures === "boolean") {
        codeLigatures = ty.codeLigatures;
      }
      const ed = prefs?.editor;
      if (typeof ed?.fontSize === "number" && Number.isFinite(ed.fontSize)) {
        editorFontSize = Math.max(11, Math.min(22, Math.round(ed.fontSize)));
      }
      if (typeof ed?.lineHeight === "number" && Number.isFinite(ed.lineHeight)) {
        editorLineHeight = Math.round(Math.max(1.3, Math.min(2.0, ed.lineHeight)) * 100) / 100;
      }
      if (typeof prefs?.locale === "string" && VALID_BOOT_LOCALES.has(prefs.locale)) {
        savedLocale = prefs.locale as BootLocale;
      } else if (prefs?.locale === "system") {
        savedLocale = undefined;
      }
    }
  } catch {
    // Ignore malformed or unavailable localStorage during early boot.
  }

  const prefersDark = win.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  const resolvedAppearance = appearance === "system" ? (prefersDark ? "dark" : "light") : appearance;
  const effectiveTheme = resolvedAppearance === "dark" && darkTheme ? darkTheme : theme;
  const sysTags =
    Array.isArray(win.navigator?.languages) && win.navigator.languages.length > 0
      ? win.navigator.languages
      : [win.navigator?.language ?? "en"];
  const negotiatedLocale = negotiateBootLocale(sysTags);
  const locale: BootLocale = savedLocale ?? negotiatedLocale;

  documentElement.dataset.theme = effectiveTheme;
  documentElement.dataset.appearance = resolvedAppearance;
  documentElement.dataset.density = density;
  documentElement.dataset.readingWidth = readingWidth;
  documentElement.dataset.textScale = textScale;
  documentElement.dataset.codeLigatures = codeLigatures ? "on" : "off";
  documentElement.dataset.fontSmoothing = fontSmoothing;
  documentElement.style?.setProperty("--text-scale", String(TEXT_SCALES[textScale] ?? 1));
  documentElement.style?.setProperty("--stage-scale", String(stageScale));
  documentElement.style?.setProperty("--prose-size", `${proseSize}px`);
  documentElement.style?.setProperty("--prose-leading", String(proseLineHeight));
  documentElement.style?.setProperty("--mono-size", `${monoSize}px`);
  documentElement.style?.setProperty("--editor-font-size", `${editorFontSize}px`);
  documentElement.style?.setProperty("--editor-line-height", String(editorLineHeight));
  documentElement.style?.setProperty("--reading-width", READING_WIDTHS[readingWidth] ?? "780px");
  documentElement.lang = locale;
  // Match the Workbench's legacy single-slider cap only when an old value was saved.
  const effectiveGlass =
    resolvedAppearance === "dark" ? (hasDarkGlass || !hasGlass ? darkGlass : Math.min(glass, 75)) : glass;
  const width = (win.innerWidth ?? Number.POSITIVE_INFINITY) / zoom;
  const height = (win.innerHeight ?? Number.POSITIVE_INFINITY) / zoom;
  const mobile = width < 720 || (width <= 900 && height <= 500);
  const stageOverride = mobile ? null : resolvedAppearance === "dark" ? darkStageGlass : stageGlass;
  const effectiveStageGlass =
    stageOverride !== null
      ? stageOverride
      : effectiveGlass <= 0
        ? 0
        : Math.max(5, Math.min(100, Math.round((effectiveGlass * STAGE_GLASS_FOLLOW_RATIO) / 5) * 5));
  const translucency = win.ramulusDesktop?.platform === "darwin";
  const reducedTransparency = win.matchMedia?.("(prefers-reduced-transparency: reduce)").matches ?? false;
  const effectiveNativeTranslucency =
    translucency && !reducedTransparency && (effectiveGlass > 0 || effectiveStageGlass > 0);
  if (effectiveNativeTranslucency) {
    documentElement.setAttribute("data-native-translucency", "");
  } else {
    documentElement.removeAttribute?.("data-native-translucency");
  }
  const effectiveTl = effectiveNativeTranslucency ? effectiveGlass / 100 : 0;
  const surfaceGlass = reducedTransparency ? 0 : effectiveGlass / 100;
  const stageTl = reducedTransparency ? 0 : effectiveStageGlass / 100;
  const backdropActive =
    !reducedTransparency && !effectiveNativeTranslucency && backdrop !== "none" && (surfaceGlass > 0 || stageTl > 0);
  documentElement.dataset.backdrop = backdrop;
  if (backdropActive) {
    documentElement.dataset.backdropActive = "true";
  } else {
    delete documentElement.dataset.backdropActive;
  }
  documentElement.style?.setProperty("--tl", String(effectiveTl));
  documentElement.style?.setProperty("--glass-surface", String(surfaceGlass));
  documentElement.style?.setProperty("--stage-tl", String(stageTl));
  if (surfaceGlass <= 0) {
    documentElement.dataset.glass = "off";
  } else {
    delete documentElement.dataset.glass;
  }
  if (stageTl <= 0) {
    documentElement.dataset.stageGlass = "off";
  } else {
    delete documentElement.dataset.stageGlass;
  }
  let customSidebarBg: string | null = null;
  const activeCustomId = resolvedAppearance === "dark" && darkTheme ? darkCustomThemeId : customThemeId;
  if (activeCustomId) {
    try {
      const rawCustom = win.localStorage?.getItem(CUSTOM_THEME_BOOT_KEY);
      if (rawCustom) {
        const parsedCustom = JSON.parse(rawCustom) as {
          version?: unknown;
          css?: unknown;
          light?: { sidebar?: unknown; surface?: unknown; isAchromaticAccent?: unknown };
          dark?: { sidebar?: unknown; surface?: unknown; isAchromaticAccent?: unknown };
        };
        const entry = parsedCustom?.version === 1 ? parsedCustom[resolvedAppearance] : null;
        if (entry && typeof parsedCustom.css === "string" && parsedCustom.css) {
          const doc = documentElement.ownerDocument;
          if (doc?.head) {
            let styleEl = doc.getElementById(CUSTOM_THEME_STYLE_ID);
            if (!styleEl) {
              styleEl = doc.createElement("style");
              styleEl.id = CUSTOM_THEME_STYLE_ID;
              doc.head.appendChild(styleEl);
            }
            styleEl.textContent = parsedCustom.css;
          }
          documentElement.dataset.customTheme = "true";
          if (entry.isAchromaticAccent === true) documentElement.dataset.accentMono = "true";
          if (typeof entry.sidebar === "string" && /^#[0-9a-fA-F]{6}$/.test(entry.sidebar)) {
            customSidebarBg = entry.sidebar;
            documentElement.style?.setProperty("--boot-bg", entry.sidebar);
          }
        }
      }
    } catch {
      // Ignore malformed custom theme boot cache.
    }
  }
  if (translucency) {
    const sidebarBg =
      customSidebarBg ??
      PALETTE_SIDEBAR_BG[effectiveTheme]?.[resolvedAppearance] ??
      (resolvedAppearance === "dark" ? "#131418" : "#f4f5f7");
    void win.ramulusDesktop?.setWindowTranslucency?.(effectiveNativeTranslucency, sidebarBg)?.catch?.(() => {});
  }
  documentElement.style?.setProperty("--native-zoom", String(zoom));
  const headerHeight = density === "compact" ? 40 : density === "comfortable" ? 48 : 44;
  win.ramulusDesktop?.setWindowZoomFactor?.(zoom, headerHeight);
  return locale;
}

export async function runDesktopBoot(options: DesktopBootOptions): Promise<boolean> {
  const {
    elements,
    documentElement,
    win,
    loadApp,
    hostTimeoutMs = DEFAULT_HOST_TIMEOUT_MS,
    slowThresholdMs = DEFAULT_SLOW_THRESHOLD_MS,
    logError = console.error,
  } = options;

  const locale = applySavedBootPrefs(documentElement, win);
  const copy = COPY[locale];

  let settled = false;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;

  function cleanup() {
    if (slowTimer !== undefined) {
      clearTimeout(slowTimer);
      slowTimer = undefined;
    }
    win.removeEventListener("error", onWindowError);
    win.removeEventListener("unhandledrejection", onUnhandledRejection);
  }

  function showFailure(headline: string, detailText?: string) {
    if (settled) return;
    settled = true;
    cleanup();
    if (elements.shell) elements.shell.dataset.bootState = "error";
    elements.status.textContent = headline;
    if (elements.detail) {
      elements.detail.textContent = detailText ?? "";
      elements.detail.hidden = !detailText;
    }
    elements.retry.textContent = copy.reload;
    elements.retry.hidden = false;
    elements.retry.addEventListener("click", () => win.reload(), { once: true });
  }

  const onWindowError: EventListener = (event) => {
    const errEvent = event as ErrorEvent;
    const cause = errEvent.error ?? errEvent.message ?? "Unknown startup error";
    logError("[desktop:boot] Uncaught error during startup:", cause);
    showFailure(copy.moduleFailed, errorDetail(cause));
  };

  const onUnhandledRejection: EventListener = (event) => {
    const rejEvent = event as PromiseRejectionEvent;
    logError("[desktop:boot] Unhandled rejection during startup:", rejEvent.reason);
    showFailure(copy.moduleFailed, errorDetail(rejEvent.reason));
  };

  elements.status.textContent = copy.starting;
  win.addEventListener("error", onWindowError);
  win.addEventListener("unhandledrejection", onUnhandledRejection);

  const bridge = win.ramulusDesktop;
  if (!bridge) {
    logError("[desktop:boot] window.ramulusDesktop is missing");
    showFailure(copy.bridgeMissing, copy.bridgeMissingDetail);
    return false;
  }

  if (slowThresholdMs > 0) {
    slowTimer = setTimeout(() => {
      slowTimer = undefined;
      if (settled) return;
      if (elements.shell) elements.shell.dataset.bootState = "slow";
      elements.status.textContent = copy.slow;
    }, slowThresholdMs);
  }

  try {
    const modulePromise = loadApp(locale).catch((error: unknown) => {
      throw new BootPhaseError("module", error);
    });
    const hostPromise = withTimeout(bridge.host(false), hostTimeoutMs, copy.hostTimeout).catch((error: unknown) => {
      throw new BootPhaseError("ipc", error);
    });

    // Legacy host-bindings.enc is loaded lazily inside bootstrap.ts only if migration is still needed,
    // so first paint never blocks on OS Keychain decrypt or double Zod parsing.
    const [appModule, connection] = await Promise.all([modulePromise, hostPromise]);
    if (settled) return false;

    try {
      appModule.startDesktopWorkbench({
        root: elements.root,
        bridge,
        connection,
        savedBindings: null,
        storageError: undefined,
      });
    } catch (error) {
      throw new BootPhaseError("mount", error);
    }

    settled = true;
    cleanup();
    return true;
  } catch (error) {
    logError("[desktop:boot] Startup failed:", error);
    const phase = error instanceof BootPhaseError ? error.phase : "mount";
    const headline = phase === "module" ? copy.moduleFailed : phase === "ipc" ? copy.ipcFailed : copy.mountFailed;
    showFailure(headline, errorDetail(error instanceof BootPhaseError ? error.cause : error));
    return false;
  }
}

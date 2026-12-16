// Declarative `.rmcompanion` custom avatar pack helpers, strict SVG sanitizer, pose fallback resolver,
// legacy 8x11 spritesheet preset, and Agent co-creation prompt builder.

import type {
  CompanionAppearance,
  CompanionAvatarStyle,
  CompanionPoseState,
  CompanionSpriteSheetSpec,
} from "@ramulus/core";
import { DEFAULT_COMPANION_AVATAR_STYLE } from "@ramulus/core";
import type { CompanionLocale } from "./catalog.ts";

export { CompanionAvatarPackManifest } from "@ramulus/core";

export const COMPANION_AVATAR_PACK_VERSION = 1 as const;

export const COMPANION_AVATAR_POSE_SLOTS = [
  "idle",
  "listening",
  "thinking",
  "running",
  "waiting",
  "celebrate",
  "wave",
  "failed",
  "sleeping",
] as const;

export const COMPANION_LAYERED_SVG_SLOTS = [
  "body",
  "head",
  "ears",
  "tail",
  "eyes_open",
  "eyes_closed",
  "eyes_happy",
  "eyes_sleep",
  "eyes_oops",
  "mouth",
  "acc",
] as const;

export const ALLOWED_AVATAR_SLOT_KEYS: ReadonlySet<string> = new Set([
  ...COMPANION_AVATAR_POSE_SLOTS,
  ...COMPANION_LAYERED_SVG_SLOTS,
  "sheet",
  "thumb",
]);

export const MAX_AVATAR_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB per asset file
export const MAX_AVATAR_PACK_BYTES = 8 * 1024 * 1024; // 8 MiB total expanded pack
export const MAX_AVATAR_FILES = 24;

/** Legacy 8×11 animated sprite atlas layout preset. */
export const LEGACY_8X11_SPRITESHEET_SPEC: CompanionSpriteSheetSpec = {
  cols: 8,
  rows: 11,
  states: {
    idle: { row: 0, frames: 1, stillFrame: 0, fps: 4, loop: true },
    wave: { row: 3, frames: 4, stillFrame: 1, fps: 7, loop: false },
    celebrate: { row: 4, frames: 5, stillFrame: 2, fps: 8, loop: false },
    running: { row: 7, frames: 6, stillFrame: 2, fps: 8, loop: true },
    thinking: { row: 7, frames: 6, stillFrame: 2, fps: 6, loop: true },
    waiting: { row: 6, frames: 6, stillFrame: 1, fps: 5, loop: true },
    failed: { row: 5, frames: 7, stillFrame: 6, fps: 8, loop: false },
    sleeping: { row: 0, frames: 1, stillFrame: 3, fps: 2, loop: true },
  },
};

const POSE_FALLBACK_CHAIN: Record<CompanionPoseState, readonly CompanionPoseState[]> = {
  idle: ["idle"],
  listening: ["listening", "idle"],
  thinking: ["thinking", "running", "idle"],
  running: ["running", "thinking", "idle"],
  waiting: ["waiting", "idle"],
  celebrate: ["celebrate", "wave", "idle"],
  wave: ["wave", "celebrate", "idle"],
  failed: ["failed", "waiting", "idle"],
  sleeping: ["sleeping", "idle"],
};

/** Resolves the best available custom asset slot for a given semantic pose, falling back gracefully to `idle`. */
export function resolveCustomPoseSlot(pose: CompanionPoseState, availableSlots: readonly string[]): string | null {
  const slotSet = new Set(availableSlots);
  for (const candidate of POSE_FALLBACK_CHAIN[pose]) {
    if (slotSet.has(candidate)) return candidate;
  }
  if (slotSet.has("idle")) return "idle";
  return availableSlots.find((s) => s !== "thumb") ?? null;
}

/** Validates a pack slot key against the strict allowlist. */
export function isAllowedAvatarSlot(slot: string): boolean {
  return ALLOWED_AVATAR_SLOT_KEYS.has(slot);
}

export type SanitizeSvgResult = { ok: true; svg: string } | { ok: false; error: string };

const FORBIDDEN_SVG_TAG_RE =
  /<\s*(script|foreignObject|iframe|object|embed|applet|link|meta|base|audio|video|canvas|form|input|textarea|button|animate|set)\b[^>]*>[\s\S]*?<\s*\/\s*\1[^>]*>|<\s*(script|foreignObject|iframe|object|embed|applet|link|meta|base|audio|video|canvas|form|input|textarea|button|animate|set)\b[^>]*\/?>/gi;
const EVENT_HANDLER_ATTR_RE = /\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const DANGEROUS_URI_RE =
  /(href|xlink:href|src)\s*=\s*(?:"\s*(?:javascript:|vbscript:|data:(?!image\/(?:png|webp|jpeg|gif);base64,)|https?:|\/\/)[^"]*"|'\s*(?:javascript:|vbscript:|data:(?!image\/(?:png|webp|jpeg|gif);base64,)|https?:|\/\/)[^']*')/gi;
const REMOTE_CSS_URL_RE = /(@import\b[^;"]*;?|url\(\s*['"]?\s*(?:https?:|\/\/|javascript:|data:text)[^)]*\))/gi;
const XML_ENTITY_RE = /<!DOCTYPE[\s\S]*?>|<!ENTITY[\s\S]*?>/gi;
const RESIDUAL_FORBIDDEN_SVG_RE =
  /<\s*(?:script|foreignObject|iframe|object|embed|applet|link|meta|base|audio|video|canvas|form|input|textarea|button|animate|set)\b|\s+on[a-z0-9_-]+\s*=|javascript\s*:|vbscript\s*:|<!(?:DOCTYPE|ENTITY)\b/i;

/**
 * Strict pure SVG sanitizer for user-uploaded or Agent-generated Companion avatars.
 * Strips executable scripts, foreignObject, SMIL animations, event handlers, XXE/DOCTYPE,
 * and external network fetches while preserving vector geometry, gradients, and clip paths.
 */
export function sanitizeAvatarSvg(raw: string): SanitizeSvgResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "Empty SVG content" };
  if (trimmed.length > MAX_AVATAR_FILE_BYTES) {
    return { ok: false, error: "SVG exceeds maximum size limit (2 MiB)" };
  }
  let cleaned = trimmed;
  // Iterate to a fixed point so nested or reconstructed markup (e.g. `<scr<script></script>ipt>` or `on<animate/>load=`)
  // cannot survive a single sanitization pass.
  for (let pass = 0; pass < 10; pass++) {
    const next = cleaned
      .replace(XML_ENTITY_RE, "")
      .replace(FORBIDDEN_SVG_TAG_RE, "")
      .replace(EVENT_HANDLER_ATTR_RE, "")
      .replace(DANGEROUS_URI_RE, "")
      .replace(REMOTE_CSS_URL_RE, "");
    if (next === cleaned) break;
    cleaned = next;
  }

  if (!/<svg\b/i.test(cleaned) || !/<\/svg\s*>/i.test(cleaned)) {
    return { ok: false, error: "Invalid SVG document: missing <svg> root element" };
  }
  if (RESIDUAL_FORBIDDEN_SVG_RE.test(cleaned)) {
    return { ok: false, error: "SVG contains disallowed executable markup" };
  }
  // Ensure SVG namespace is present so standalone `<img>` rendering always succeeds.
  cleaned = cleaned.replace(/<svg\b([^>]*)>/i, (match, attrs: string) => {
    if (/\bxmlns\s*=/i.test(attrs)) return match;
    return `<svg xmlns="http://www.w3.org/2000/svg"${attrs}>`;
  });
  return { ok: true, svg: cleaned };
}

export type AgentAvatarCraftStyle = "layered_svg" | "stickers" | "spritesheet";

/**
 * Builds a structured creative brief for asking a Companion/Agent to craft and import a custom Companion avatar
 * via `ramulus companion avatar import`.
 */
export function buildAgentAvatarPrompt(opts: {
  locale: CompanionLocale;
  companionName: string;
  style: AgentAvatarCraftStyle;
  frame?: CompanionAvatarStyle;
  concept?: string;
  appearance?: Pick<CompanionAppearance, "speciesId" | "colorwayId">;
}): string {
  const idea = opts.concept?.trim();
  const templates: Record<
    CompanionLocale,
    {
      intro: (name: string) => string;
      styles: Record<AgentAvatarCraftStyle, string>;
      formatLabel: string;
      craft: string;
      ideaLine: (concept: string | undefined) => string;
      outro: string;
    }
  > = {
    "zh-CN": {
      intro: (name) => `请帮我为「${name}」定制一套全新的 Companion 形象。`,
      styles: {
        layered_svg:
          "分层矢量瓷感木偶（layered_svg：body / head / ears / tail / eyes_open / eyes_closed / eyes_happy 等 192×208 透明分层 SVG，享受完整自然眨眼、甩尾、视线微跟随与配饰惯性动画）",
        stickers:
          "多状态表情包（stickers：包含 idle / wave / thinking / running / waiting / celebrate / sleeping / failed 透明背景立绘或动图）",
        spritesheet: "自定义动画精灵表（spritesheet：清晰行列网格与 manifest.json 帧率配置）",
      },
      formatLabel: "- 目标形式：",
      craft: "- 风格基调：克制温润的任天堂 / 素瓷摆件质感，圆润留白，在浅色与深色主题下都清晰和谐。",
      ideaLine: (c) =>
        c ? `- 我的灵感描述：${c}` : "- 我的灵感描述：（可补充你想要的动物、颜色、气质，或直接附上一张参考图）",
      outro:
        "制作完成后，请按 `ramulus-companion-main` 中的自定义形象规范生成目录（含 `manifest.json` 与素材文件），并用 `ramulus companion avatar import candidate.rmcompanion --json` 直接应用到当前 Companion，再向我展示效果说明。",
    },
    "zh-TW": {
      intro: (name) => `請幫我為「${name}」量身打造一套全新的 Companion 形象。`,
      styles: {
        layered_svg:
          "分層向量素瓷木偶（layered_svg：body / head / ears / tail / eyes_open / eyes_closed / eyes_happy 等 192×208 透明分層 SVG，支援完整自然眨眼、擺尾、視線微跟隨與配件慣性動畫）",
        stickers:
          "多狀態表情貼圖組（stickers：包含 idle / wave / thinking / running / waiting / celebrate / sleeping / failed 透明背景立繪或動圖）",
        spritesheet: "自訂動畫精靈圖（spritesheet：清晰行列格線與 manifest.json 影格率設定）",
      },
      formatLabel: "- 目標形式：",
      craft: "- 風格基調：溫潤克制的任天堂／素瓷擺飾質感，圓潤留白，在淺色與深色主題下皆清晰和諧。",
      ideaLine: (c) =>
        c ? `- 我的靈感描述：${c}` : "- 我的靈感描述：（可補充你想要的動物、配色、氣質，或直接附上一張參考圖）",
      outro:
        "製作完成後，請依 `ramulus-companion-main` 的自訂形象規範產生資料夾（含 `manifest.json` 與素材檔），並以 `ramulus companion avatar import candidate.rmcompanion --json` 直接套用到目前 Companion，再向我展示效果說明。",
    },
    en: {
      intro: (name) => `Please craft a custom Companion appearance for "${name}".`,
      styles: {
        layered_svg:
          "Layered SVG porcelain puppet (`layered_svg`: separate 192×208 transparent SVGs for `body`, `head`, `ears`, `tail`, `eyes_open`, `eyes_closed`, `eyes_happy` for full organic blink, tail sway, gaze parallax, and accessory lag)",
        stickers:
          "Multi-state expression pack (`stickers`: transparent `idle`, `wave`, `thinking`, `running`, `waiting`, `celebrate`, `sleeping`, `failed` portraits or animated WebP/GIF)",
        spritesheet: "Custom sprite sheet (`spritesheet`: clean grid + `manifest.json` row/fps metadata)",
      },
      formatLabel: "- Target format: ",
      craft:
        "- Visual craft: poised, warm Nintendo / glazed-porcelain figurine feel, soft rounded forms that read cleanly in both Light and Dark themes.",
      ideaLine: (c) =>
        c
          ? `- Creative direction: ${c}`
          : "- Creative direction: (describe your dream creature, colors, vibe, or attach a reference photo)",
      outro:
        "Follow the custom avatar specification in `ramulus-companion-main`, build the folder (`manifest.json` + assets), apply it directly with `ramulus companion avatar import candidate.rmcompanion --json`, and let me know when it’s live!",
    },
    ja: {
      intro: (name) => `「${name}」のカスタム Companion アバターを作成してください。`,
      styles: {
        layered_svg:
          "レイヤー SVG ポーセリン人形（`layered_svg`: `body` / `head` / `ears` / `tail` / `eyes_open` / `eyes_closed` / `eyes_happy` の 192×208 透過 SVG で自然な瞬き・尻尾・視線追従に対応）",
        stickers:
          "マルチ状態スタンプパック（`stickers`: `idle` / `wave` / `thinking` / `running` / `waiting` / `celebrate` / `sleeping` / `failed` の透過イラストまたはアニメーション）",
        spritesheet: "カスタムスプライトシート（`spritesheet`: 均一グリッド + `manifest.json` の行・FPS 定義）",
      },
      formatLabel: "- 対象形式：",
      craft:
        "- デザイン指針：任天堂や白磁フィギュアのような温かく品のある丸みと余白、ライト／ダーク両テーマで映える視認性。",
      ideaLine: (c) =>
        c ? `- イメージの希望：${c}` : "- イメージの希望：（モチーフの動物、色味、雰囲気、または参考画像を追加）",
      outro:
        "`ramulus-companion-main` のカスタムアバター仕様に従ってフォルダー（`manifest.json` と素材）を作成し、`ramulus companion avatar import candidate.rmcompanion --json` で適用して結果を教えてください。",
    },
    ko: {
      intro: (name) => `"${name}"의 맞춤 Companion 아바타를 제작해 주세요.`,
      styles: {
        layered_svg:
          "레이어 SVG 도자기 인형(`layered_svg`: `body` / `head` / `ears` / `tail` / `eyes_open` / `eyes_closed` / `eyes_happy` 192×208 투명 SVG로 자연스러운 깜빡임·꼬리·시선 반응 지원)",
        stickers:
          "다중 상태 스티커 팩(`stickers`: `idle` / `wave` / `thinking` / `running` / `waiting` / `celebrate` / `sleeping` / `failed` 투명 일러스트 또는 애니메이션)",
        spritesheet: "맞춤 스프라이트 시트(`spritesheet`: 깔끔한 그리드 + `manifest.json` 행/FPS 메타데이터)",
      },
      formatLabel: "- 대상 형식: ",
      craft:
        "- 비주얼 톤: 따뜻하고 절제된 닌텐도 / 백자 피규어 질감, 부드러운 둥근 형태로 라이트·다크 테마 모두에서 선명하게 보이도록 구성.",
      ideaLine: (c) =>
        c ? `- 원하는 콘셉트: ${c}` : "- 원하는 콘셉트: (원하는 동물, 색상, 분위기 또는 참고 이미지를 알려 주세요)",
      outro:
        "`ramulus-companion-main`의 맞춤 아바타 규격에 따라 폴더(`manifest.json` 및 에셋)를 만들고 `ramulus companion avatar import candidate.rmcompanion --json`으로 적용한 뒤 결과를 알려 주세요.",
    },
    es: {
      intro: (name) => `Crea una apariencia personalizada de Companion para «${name}».`,
      styles: {
        layered_svg:
          "Marioneta SVG por capas (`layered_svg`: SVG transparentes de 192×208 para `body`, `head`, `ears`, `tail`, `eyes_open`, `eyes_closed`, `eyes_happy` con parpadeo y movimiento naturales)",
        stickers:
          "Paquete de expresiones (`stickers`: ilustraciones o animaciones transparentes para `idle`, `wave`, `thinking`, `running`, `waiting`, `celebrate`, `sleeping`, `failed`)",
        spritesheet: "Hoja de sprites (`spritesheet`: cuadrícula limpia + metadatos de filas/fps en `manifest.json`)",
      },
      formatLabel: "- Formato objetivo: ",
      craft:
        "- Estilo visual: tacto cálido de figurilla de porcelana / Nintendo, formas redondeadas y limpias en temas claro y oscuro.",
      ideaLine: (c) =>
        c
          ? `- Idea creativa: ${c}`
          : "- Idea creativa: (describe la criatura, colores, estilo o adjunta una referencia)",
      outro:
        "Sigue la especificación de `ramulus-companion-main`, genera la carpeta (`manifest.json` + recursos), aplícala con `ramulus companion avatar import candidate.rmcompanion --json` y avísame cuando esté lista.",
    },
    fr: {
      intro: (name) => `Crée une apparence de Companion personnalisée pour « ${name} ».`,
      styles: {
        layered_svg:
          "Marionnette SVG en couches (`layered_svg` : SVG transparents 192×208 pour `body`, `head`, `ears`, `tail`, `eyes_open`, `eyes_closed`, `eyes_happy` avec clignement et mouvements fluides)",
        stickers:
          "Pack d’expressions multi-états (`stickers` : visuels ou animations transparents `idle`, `wave`, `thinking`, `running`, `waiting`, `celebrate`, `sleeping`, `failed`)",
        spritesheet:
          "Feuille de sprites (`spritesheet` : grille régulière + métadonnées lignes/fps dans `manifest.json`)",
      },
      formatLabel: "- Format souhaité : ",
      craft:
        "- Style visuel : esthétique douce de figurine en porcelaine / Nintendo, formes arrondies lisibles en thème clair comme sombre.",
      ideaLine: (c) =>
        c
          ? `- Direction créative : ${c}`
          : "- Direction créative : (décris la créature, les couleurs, l’ambiance ou joins une image de référence)",
      outro:
        "Suis les spécifications d’avatar personnalisé de `ramulus-companion-main`, génère le dossier (`manifest.json` + ressources), applique-le via `ramulus companion avatar import candidate.rmcompanion --json` et préviens-moi dès que c’est prêt.",
    },
    de: {
      intro: (name) => `Erstelle ein individuelles Companion-Erscheinungsbild für „${name}“.`,
      styles: {
        layered_svg:
          "Geschichtete SVG-Porzellanfigur (`layered_svg`: separate 192×208 transparente SVGs für `body`, `head`, `ears`, `tail`, `eyes_open`, `eyes_closed`, `eyes_happy` mit natürlichem Blinzeln und Bewegung)",
        stickers:
          "Ausdruckspaket (`stickers`: transparente Grafiken oder Animationen für `idle`, `wave`, `thinking`, `running`, `waiting`, `celebrate`, `sleeping`, `failed`)",
        spritesheet: "Eigenes Spritesheet (`spritesheet`: sauberes Raster + Zeilen-/FPS-Metadaten in `manifest.json`)",
      },
      formatLabel: "- Zielformat: ",
      craft:
        "- Visueller Stil: warmes Nintendo-/Porzellanfigur-Gefühl mit weichen, runden Formen, klar lesbar im hellen und dunklen Design.",
      ideaLine: (c) =>
        c
          ? `- Kreative Richtung: ${c}`
          : "- Kreative Richtung: (beschreibe Tier, Farben, Stimmung oder füge ein Referenzbild an)",
      outro:
        "Folge der Avatar-Spezifikation in `ramulus-companion-main`, erstelle den Ordner (`manifest.json` + Assets), wende ihn mit `ramulus companion avatar import candidate.rmcompanion --json` an und gib mir Bescheid.",
    },
    "pt-BR": {
      intro: (name) => `Crie uma aparência personalizada de Companion para "${name}".`,
      styles: {
        layered_svg:
          "Boneco SVG em camadas (`layered_svg`: SVGs transparentes 192×208 para `body`, `head`, `ears`, `tail`, `eyes_open`, `eyes_closed`, `eyes_happy` com piscar e movimentos naturais)",
        stickers:
          "Pacote de expressões (`stickers`: ilustrações ou animações transparentes para `idle`, `wave`, `thinking`, `running`, `waiting`, `celebrate`, `sleeping`, `failed`)",
        spritesheet: "Planilha de sprites (`spritesheet`: grade limpa + metadados de linhas/fps em `manifest.json`)",
      },
      formatLabel: "- Formato desejado: ",
      craft:
        "- Estilo visual: estética acolhedora de estatueta de porcelana / Nintendo, formas suaves que ficam nítidas nos temas claro e escuro.",
      ideaLine: (c) =>
        c
          ? `- Direção criativa: ${c}`
          : "- Direção criativa: (descreva a criatura, cores, estilo ou anexe uma referência)",
      outro:
        "Siga a especificação de avatar em `ramulus-companion-main`, monte a pasta (`manifest.json` + assets), aplique com `ramulus companion avatar import candidate.rmcompanion --json` e me avise quando estiver pronto.",
    },
    ru: {
      intro: (name) => `Создай кастомный образ Companion для «${name}».`,
      styles: {
        layered_svg:
          "Послойная SVG-фигурка (`layered_svg`: отдельные прозрачные SVG 192×208 для `body`, `head`, `ears`, `tail`, `eyes_open`, `eyes_closed`, `eyes_happy` с живым морганием и анимацией)",
        stickers:
          "Набор эмоций (`stickers`: прозрачные портреты или анимации для `idle`, `wave`, `thinking`, `running`, `waiting`, `celebrate`, `sleeping`, `failed`)",
        spritesheet: "Спрайт-лист (`spritesheet`: ровная сетка + метаданные строк и fps в `manifest.json`)",
      },
      formatLabel: "- Целевой формат: ",
      craft:
        "- Визуальный стиль: тёплая эстетика фарфоровой фигурки в духе Nintendo, мягкие формы, аккуратный вид в светлой и тёмной темах.",
      ideaLine: (c) =>
        c
          ? `- Творческая идея: ${c}`
          : "- Творческая идея: (опишите существо, цвета, настроение или приложите референс)",
      outro:
        "Следуй спецификации в `ramulus-companion-main`, собери папку (`manifest.json` + ассеты), примени через `ramulus companion avatar import candidate.rmcompanion --json` и покажи результат.",
    },
  };
  const tpl = templates[opts.locale] ?? templates.en;
  return [
    tpl.intro(opts.companionName),
    `${tpl.formatLabel}${tpl.styles[opts.style]}`,
    tpl.craft,
    tpl.ideaLine(idea),
    "ramulus companion avatar export before.rmcompanion --json",
    `ramulus companion avatar create candidate.rmcompanion --source <dir> --frame ${opts.frame ?? DEFAULT_COMPANION_AVATAR_STYLE} --json`,
    "ramulus companion avatar inspect candidate.rmcompanion --json",
    "",
    tpl.outro,
  ].join("\n");
}

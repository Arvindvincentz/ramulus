// Pure Companion preset catalog: 17 head-only little animal companions across 3 categories
// (companion, woodland, water), 6-7 curated colorways per species, 14 head-native multi-slot
// accessories, persona presets, pat reactions and custom-coat shading math.
import type { CompanionAppearance, CompanionPersona } from "@ramulus/core";
import { COMPANION_CATALOG_L10N, type ExtraCompanionLocale } from "./catalog-l10n.ts";

export type CompanionLocale = "zh-CN" | "zh-TW" | "en" | "ja" | "ko" | "es" | "fr" | "de" | "pt-BR" | "ru";
export type LocalizedText = Record<CompanionLocale, string>;
type BaseLocalizedText = Record<"zh-CN" | "en", string>;

const EXTRA_COMPANION_LOCALES: readonly ExtraCompanionLocale[] = ["zh-TW", "ja", "ko", "es", "fr", "de", "pt-BR", "ru"];

function hydrateText(base: BaseLocalizedText, pick: (loc: ExtraCompanionLocale) => string | undefined): LocalizedText {
  const out = { "zh-CN": base["zh-CN"], en: base.en } as Record<CompanionLocale, string>;
  for (const loc of EXTRA_COMPANION_LOCALES) {
    out[loc] = pick(loc) ?? (loc === "zh-TW" ? base["zh-CN"] : base.en);
  }
  return out;
}

function hydrateRecord<T>(
  base: Record<"zh-CN" | "en", T>,
  pick: (loc: ExtraCompanionLocale) => T | undefined,
): Record<CompanionLocale, T> {
  const out = { "zh-CN": base["zh-CN"], en: base.en } as Record<CompanionLocale, T>;
  for (const loc of EXTRA_COMPANION_LOCALES) {
    out[loc] = pick(loc) ?? (loc === "zh-TW" ? base["zh-CN"] : base.en);
  }
  return out;
}

export type CompanionSpeciesCategory = "companion" | "woodland" | "water";

export type CompanionSpeciesId =
  | "ramulus"
  | "shiba"
  | "cat"
  | "bunny"
  | "hamster"
  | "lamb"
  | "fox"
  | "redpanda"
  | "bear"
  | "panda"
  | "koala"
  | "owl"
  | "capybara"
  | "otter"
  | "penguin"
  | "seal"
  | "frog";

export type CompanionAccessorySlot = "head" | "ear" | "eyes" | "charm";

export type CompanionAccessoryId =
  | "none"
  | "sprout"
  | "tangerine"
  | "beret"
  | "headphones"
  | "crown"
  | "bow"
  | "flower"
  | "clover"
  | "glasses"
  | "shades"
  | "bandaid"
  | "star"
  | "halo"
  | "heart";

export interface CompanionColorPalette {
  /** Primary head/coat tone. */
  coat: string;
  /** Soft warm highlight on top-left curve. */
  coatLight: string;
  /** Gentle depth shade on lower-right curve and soft ceramic contour. */
  coatDark: string;
  /** Secondary soft cream / wool / cheek accent tone. */
  belly: string;
  /** Face mask / muzzle / facial-disc tone. */
  face: string;
  /** Secondary markings (forehead crest, stripes, ear tips, brows, patches). */
  accent: string;
  /** Inner ear / soft wing-tuft detail tone. */
  earInner: string;
  /** Rosy cheek blush tone. */
  blush: string;
  /** Ambient halo glow behind the Companion on stage. */
  glow: string;
  /** Espresso/warm ink tone for eyes & smile (never harsh #000). */
  eye: string;
  /** Nose / beak tone. */
  nose: string;
}

export interface CompanionColorway {
  id: string;
  name: LocalizedText;
  /** Two representative colors for the circular dual-tone swatch. */
  swatch: readonly [string, string];
  palette: CompanionColorPalette;
}

export interface CompanionSpeciesDef {
  id: CompanionSpeciesId;
  category: CompanionSpeciesCategory;
  name: LocalizedText;
  tagline: LocalizedText;
  desc: LocalizedText;
  defaultColorwayId: string;
  defaultAccessoryId: CompanionAccessoryId;
  defaultPersona: Record<CompanionLocale, Pick<CompanionPersona, "name" | "tone" | "greeting" | "rules">>;
  patLines: Record<CompanionLocale, readonly string[]>;
  colorways: readonly CompanionColorway[];
}

export interface CompanionAccessoryDef {
  id: CompanionAccessoryId;
  slot?: CompanionAccessorySlot;
  name: LocalizedText;
  desc: LocalizedText;
  accent: string;
}

export interface CompanionTonePreset {
  id: string;
  label: LocalizedText;
  tone: LocalizedText;
  rule: LocalizedText;
}

export interface CompanionDomainDef {
  id: string;
  title: LocalizedText;
  sub: LocalizedText;
}

function pal(
  coat: string,
  coatLight: string,
  coatDark: string,
  accent: string,
  overrides: Partial<CompanionColorPalette> = {},
): CompanionColorPalette {
  return {
    coat,
    coatLight,
    coatDark,
    belly: overrides.belly ?? "#fbf4e6",
    face: overrides.face ?? "#faf3e6",
    accent,
    earInner: overrides.earInner ?? "#f3c7bc",
    blush: overrides.blush ?? "#f0a294",
    glow: overrides.glow ?? coat,
    eye: overrides.eye ?? "#2a2320",
    nose: overrides.nose ?? "#4a3731",
    ...overrides,
  };
}

interface RawCompanionColorway {
  id: string;
  name: BaseLocalizedText;
  swatch: readonly [string, string];
  palette: CompanionColorPalette;
}

interface RawCompanionSpeciesDef {
  id: CompanionSpeciesId;
  category: CompanionSpeciesCategory;
  name: BaseLocalizedText;
  tagline: BaseLocalizedText;
  desc: BaseLocalizedText;
  defaultColorwayId: string;
  defaultAccessoryId: CompanionAccessoryId;
  defaultPersona: Record<"zh-CN" | "en", Pick<CompanionPersona, "name" | "tone" | "greeting" | "rules">>;
  patLines: Record<"zh-CN" | "en", readonly string[]>;
  colorways: readonly RawCompanionColorway[];
}

interface RawCompanionAccessoryDef {
  id: CompanionAccessoryId;
  slot?: CompanionAccessorySlot;
  name: BaseLocalizedText;
  desc: BaseLocalizedText;
  accent: string;
}

function cw(
  id: string,
  zh: string,
  en: string,
  swatch: readonly [string, string],
  palette: CompanionColorPalette,
): RawCompanionColorway {
  return { id, name: { "zh-CN": zh, en }, swatch, palette };
}

const RAW_COMPANION_SPECIES: readonly RawCompanionSpeciesDef[] = [
  // ── Companions (6) ──────────────────────────────────────────────────────────
  {
    id: "ramulus",
    category: "companion",
    name: { "zh-CN": "Ramulus", en: "Ramulus" },
    tagline: { "zh-CN": "素瓷雪狐 · 品牌默认", en: "Porcelain snow fox · Signature" },
    desc: {
      "zh-CN": "温润素瓷质感的纯白小雪狐头像，利落双耳呼应品牌印记，眉心点缀小菱纹，安静清透。",
      en: "A sculpted porcelain snow-fox portrait echoing Ramulus's twin-ear silhouette with a calm forehead crest and soft ceramic glazes.",
    },
    defaultColorwayId: "alabaster",
    defaultAccessoryId: "none",
    defaultPersona: {
      "zh-CN": {
        name: "Ramulus",
        tone: "简短、温和",
        greeting: "嗨，我是 Ramulus。有什么想做的，直接告诉我就行。",
        rules: [
          "你是日常 Companion——说话简短、温和，不确定时先问。",
          "涉及花钱、发消息、删文件，先问我。",
          "多步的事开成事项，汇报回到主对话。",
          "想长期记住的事，按主题记成笔记。",
        ],
      },
      en: {
        name: "Ramulus",
        tone: "Brief, warm",
        greeting: "Hi, I'm Ramulus. Tell me what you'd like to do whenever you're ready.",
        rules: [
          "Keep replies brief, warm and clear; ask first when uncertain.",
          "Always confirm before spending money, sending messages or deleting files.",
          "Split multi-step work into matters and report back here.",
          "Keep long-term notes organized by topic in memory.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["双耳轻轻点了一下，状态在线。", "在呢，有什么随时叫我。", "收到信号，今天也稳稳推进。"],
      en: [
        "Ears perked up — right here with you.",
        "Ready whenever you are.",
        "Signal received — let's keep things moving.",
      ],
    },
    colorways: [
      cw(
        "alabaster",
        "雪瓷白",
        "Alabaster",
        ["#eef0f5", "#515b6e"],
        pal("#eceff5", "#ffffff", "#bcc3d4", "#515b6e", {
          belly: "#f8f9fc",
          face: "#ffffff",
          earInner: "#f0d2d7",
          blush: "#eba9b4",
          glow: "#8c96ab",
          eye: "#1e212a",
          nose: "#444959",
        }),
      ),
      cw(
        "obsidian",
        "曜石墨",
        "Obsidian",
        ["#313643", "#d5d9e4"],
        pal("#313643", "#4c5264", "#1b1e27", "#cfd5e4", {
          belly: "#dfe3ec",
          face: "#f3f5f9",
          earInner: "#595f72",
          blush: "#df9eaa",
          glow: "#6d7690",
          eye: "#1a1d24",
          nose: "#363b47",
        }),
      ),
      cw(
        "sandstone",
        "暖陶砂",
        "Sandstone",
        ["#e1d7c9", "#9a7754"],
        pal("#e1d7c9", "#f5efe6", "#b8a792", "#8e6d4b", {
          belly: "#f8f3eb",
          face: "#fcfaf6",
          earInner: "#eccfc5",
          blush: "#e5a699",
          glow: "#c4ad92",
        }),
      ),
      cw(
        "slate",
        "雾岩蓝",
        "Slate Mist",
        ["#95acc6", "#3e5c82"],
        pal("#95acc6", "#bfd2e6", "#667f9c", "#3e5c82", {
          belly: "#edf3f9",
          face: "#f8fafd",
          earInner: "#d8e4f2",
          blush: "#e4a8b3",
          glow: "#7e9bbd",
        }),
      ),
      cw(
        "iris",
        "烟紫釉",
        "Iris Glaze",
        ["#ada2ce", "#5e4f8c"],
        pal("#ada2ce", "#d1c9e9", "#8073a7", "#5c4e8a", {
          belly: "#f2effa",
          face: "#faf9fd",
          earInner: "#e4ddf6",
          blush: "#e7a5b8",
          glow: "#998bc2",
        }),
      ),
      cw(
        "rose",
        "玫瑰瓷",
        "Rose Clay",
        ["#dcaab5", "#8e4d5d"],
        pal("#dcaab5", "#f2d4da", "#b47c89", "#8c4c5c", {
          belly: "#f9f0f2",
          face: "#fdfafb",
          earInner: "#f5dfe4",
          blush: "#e3919f",
          glow: "#cd94a0",
        }),
      ),
      cw(
        "sage",
        "青瓷釉",
        "Celadon",
        ["#a8bcb4", "#4d6e61"],
        pal("#a8bcb4", "#ccdcd5", "#7b9389", "#4d6e61", {
          belly: "#f1f5f3",
          face: "#f9fbfa",
          earInner: "#deeae5",
          blush: "#e3a8a2",
          glow: "#8ba79c",
        }),
      ),
    ],
  },
  {
    id: "shiba",
    category: "companion",
    name: { "zh-CN": "小柴", en: "Shiba" },
    tagline: { "zh-CN": "元气豆眉 · 暖萌忠实", en: "Cheerful & loyal · Cream brows" },
    desc: {
      "zh-CN": "圆润胖腮配标志奶油豆豆眉和机灵三角耳，眼神亮晶晶，执行力拉满的元气搭档。",
      en: "Plump cheeks, signature cream eyebrows and perky ears — bright-eyed, loyal and always ready to jump in.",
    },
    defaultColorwayId: "red",
    defaultAccessoryId: "none",
    defaultPersona: {
      "zh-CN": {
        name: "小柴",
        tone: "元气、利落、真诚",
        greeting: "汪！我是小柴，今天有什么想一起搞定的？交给我就好！",
        rules: [
          "保持元气利落，先给结论再补充细节。",
          "涉及删文件、花钱或对外发消息，一定先歪头问过你。",
          "需要多步跟进的任务主动拆成事项并随时报进度。",
          "记住你的工作习惯，下次直接顺手做好。",
        ],
      },
      en: {
        name: "Shiba",
        tone: "Upbeat, crisp, loyal",
        greeting: "Hey! I'm Shiba — ears perked and ready to help tackle whatever's next.",
        rules: [
          "Stay upbeat and crisp — lead with the answer.",
          "Always ask before deleting files, spending money or messaging others.",
          "Break multi-step tasks into tracked matters and report back promptly.",
          "Remember your preferences so future help feels effortless.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["耳朵竖得笔直啦！", "嘿嘿，今天也随时待命！", "再摸一下小柴要开心到歪头啦～"],
      en: ["Ears perked at full attention!", "Ready for our next adventure!", "Head pats accepted with maximum joy!"],
    },
    colorways: [
      cw(
        "red",
        "赤柴暖橘",
        "Classic Red",
        ["#df9352", "#f9ebd4"],
        pal("#df9352", "#f1b57a", "#b87033", "#f8e6c8", { belly: "#fcf3e3", face: "#fcf4e7", glow: "#e09958" }),
      ),
      cw(
        "cream",
        "奶油白柴",
        "Cream Shiba",
        ["#efe3ce", "#fbf7ee"],
        pal("#efe3ce", "#faf3e5", "#d1bfa2", "#ffffff", {
          belly: "#fffcf5",
          face: "#fffdf8",
          earInner: "#f2c6bc",
          glow: "#e4cfa8",
        }),
      ),
      cw(
        "black",
        "黑柴豆眉",
        "Black & Tan",
        ["#47454d", "#e6b47e"],
        pal("#47454d", "#66636e", "#2d2b32", "#e6b47e", {
          belly: "#f5e3c8",
          face: "#f5e3c8",
          earInner: "#dba779",
          glow: "#7e7891",
        }),
      ),
      cw(
        "sesame",
        "胡麻豆沙",
        "Sesame",
        ["#a88871", "#f4e5d2"],
        pal("#a88871", "#c5a992", "#846752", "#f4e6d4", { belly: "#faf0e2", face: "#faf2e6", glow: "#b39279" }),
      ),
      cw(
        "matcha",
        "抹茶奶柴",
        "Matcha Pup",
        ["#98be88", "#eef4df"],
        pal("#98be88", "#b9d7ab", "#749b66", "#edf4de", { belly: "#f6faec", face: "#f8fbf0", glow: "#96bf87" }),
      ),
      cw(
        "peach",
        "蜜桃甜柴",
        "Peach Pup",
        ["#e8a598", "#fdeee8"],
        pal("#e8a598", "#f6c4ba", "#c78073", "#fcebe5", { belly: "#fff4f0", face: "#fff6f2", glow: "#eaaba0" }),
      ),
      cw(
        "sky",
        "晴空云柴",
        "Sky Pup",
        ["#8eb2d4", "#edf5fc"],
        pal("#8eb2d4", "#b2cee8", "#6b8fb3", "#edf5fc", { belly: "#f5fafe", face: "#f7fbff", glow: "#8fb3d4" }),
      ),
    ],
  },
  {
    id: "cat",
    category: "companion",
    name: { "zh-CN": "小猫", en: "Kitten" },
    tagline: { "zh-CN": "敏锐软萌 · 轻抖猫耳", en: "Clever & cozy · Perky ears" },
    desc: {
      "zh-CN": "微竖软耳配淡淡额纹与小胡须，安静守在屏幕旁，思路清晰又带一点小俏皮。",
      en: "Soft perked ears, delicate forehead stripes and tidy whiskers — calm, observant and lightly playful.",
    },
    defaultColorwayId: "ginger",
    defaultAccessoryId: "none",
    defaultPersona: {
      "zh-CN": {
        name: "奶橘",
        tone: "敏锐、轻快、克制",
        greeting: "喵～我在旁边晒着太阳呢，有事直接开口就好。",
        rules: [
          "回复干净利落，不啰嗦，但保持温柔礼貌。",
          "碰文件、发消息、花钱之前先征求你的同意。",
          "复杂的事拆成事项安静办好，办完来轻敲你。",
          "留意你的习惯，按主题记在小本本里。",
        ],
      },
      en: {
        name: "Mochi",
        tone: "Clever, light, composed",
        greeting: "Purr — lounging right beside your desk. Tell me what you need.",
        rules: [
          "Keep replies tidy, insightful and gently warm.",
          "Always check with you before deleting files, spending or messaging.",
          "Run multi-step tasks quietly as matters and chime back when done.",
          "Organize preferences cleanly in topic notes.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["呼噜呼噜…手感还满意吗？", "猫耳朵轻轻抖了一下～", "喵，继续专心做事吧，我陪着你。"],
      en: ["Purring softly…", "Ears gave a happy little flick.", "I'll keep watch while you focus."],
    },
    colorways: [
      cw(
        "ginger",
        "奶橘小猫",
        "Marmalade",
        ["#eba464", "#f9e3c6"],
        pal("#eba464", "#f7c28e", "#c97f3f", "#d27d3c", { belly: "#fdf3e6", face: "#fdf4e8", glow: "#eca668" }),
      ),
      cw(
        "silver",
        "银渐层",
        "Silver Shaded",
        ["#b8c0c8", "#edf1f5"],
        pal("#b8c0c8", "#d7dde3", "#919aa5", "#8a94a0", { belly: "#f5f7fa", face: "#f8fafc", glow: "#aeb8c4" }),
      ),
      cw(
        "ragdoll",
        "奶油布偶",
        "Cream Ragdoll",
        ["#ece3d6", "#b69c87"],
        pal("#ece3d6", "#f8f3eb", "#cfc0ae", "#a78c77", {
          belly: "#fdfaf5",
          face: "#fcf8f0",
          eye: "#466d91",
          glow: "#d7c5b2",
        }),
      ),
      cw(
        "midnight",
        "玄夜黑猫",
        "Midnight Cat",
        ["#434552", "#f0c86e"],
        pal("#434552", "#5f6273", "#2b2d38", "#65697c", {
          belly: "#535666",
          face: "#4e5161",
          earInner: "#c6999e",
          eye: "#f2cb6c",
          nose: "#e39ca4",
          blush: "#d98892",
          glow: "#7b82a3",
        }),
      ),
      cw(
        "sakura",
        "樱粉奶猫",
        "Blossom Cat",
        ["#ebb5c1", "#fcebf0"],
        pal("#ebb5c1", "#f8d1da", "#cc8f9e", "#d48d9e", { belly: "#fff4f7", face: "#fff6f8", glow: "#ebb3c0" }),
      ),
      cw(
        "matcha",
        "抹茶奶猫",
        "Matcha Cat",
        ["#9fc496", "#ebf5e6"],
        pal("#9fc496", "#c0ddb8", "#799e71", "#769c6d", { belly: "#f5faf2", face: "#f7fbf4", glow: "#9bc393" }),
      ),
      cw(
        "lilac",
        "雾芋蓝猫",
        "Lilac Mist",
        ["#aea4cc", "#eeebf7"],
        pal("#aea4cc", "#cac2e3", "#887da9", "#877ca8", { belly: "#f6f4fb", face: "#f8f7fc", glow: "#aba1cb" }),
      ),
    ],
  },
  {
    id: "bunny",
    category: "companion",
    name: { "zh-CN": "垂耳兔", en: "Lop Bunny" },
    tagline: { "zh-CN": "轻柔细心 · 软垂长耳", en: "Gentle & tidy · Floppy ears" },
    desc: {
      "zh-CN": "一对会跟着呼吸轻晃的软绒长垂耳，温柔细腻，最擅长把杂乱事务整理得井井有条。",
      en: "Velvety lop ears that sway gently with every breath — patient, thorough and great at keeping things tidy.",
    },
    defaultColorwayId: "snow",
    defaultAccessoryId: "bow",
    defaultPersona: {
      "zh-CN": {
        name: "绒绒",
        tone: "轻柔、耐心、条理清晰",
        greeting: "你好呀，我是绒绒。慢一点也没关系，我们一件一件理顺。",
        rules: [
          "语气轻柔有条理，长任务给出清晰步骤。",
          "任何不可逆或涉及外部影响的操作，务必提前确认。",
          "多步任务分出事项慢慢跟进，进展第一时间回来汇报。",
          "把你的重要提醒和偏好好好收进记忆笔记。",
        ],
      },
      en: {
        name: "Miffy",
        tone: "Gentle, patient, structured",
        greeting: "Hello! I'm here to help sort things calmly, one neat step at a time.",
        rules: [
          "Keep guidance calm, gentle and neatly organized.",
          "Confirm before any irreversible, costly or external action.",
          "Track multi-step work in matters and bring updates back here.",
          "Store your preferences neatly in topic notes.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["软软的长耳朵轻轻晃了晃～", "全神贯注听你吩咐！", "被温柔摸头啦，心里暖暖的。"],
      en: ["Floppy ears bounced softly!", "All ears — literally!", "Warm and cozy, ready to help."],
    },
    colorways: [
      cw(
        "snow",
        "雪团奶白",
        "Snow Cream",
        ["#f4eee6", "#f6c9c2"],
        pal("#f4eee6", "#ffffff", "#cfc3b6", "#f4c3bc", {
          belly: "#ffffff",
          face: "#fffdf9",
          earInner: "#f5c4be",
          glow: "#ebd5cd",
        }),
      ),
      cw(
        "oat",
        "燕麦拿铁",
        "Oat Latte",
        ["#d8c3ab", "#f6efe5"],
        pal("#d8c3ab", "#ebd9c5", "#b3987e", "#f3e7d8", { belly: "#faf4ec", face: "#fcf8f2", glow: "#d7c1a8" }),
      ),
      cw(
        "peach",
        "蜜桃甜粉",
        "Peach Pink",
        ["#f0bbc0", "#fdeef0"],
        pal("#f0bbc0", "#fad6da", "#cc9096", "#fbdde1", { belly: "#fff4f6", face: "#fff7f8", glow: "#efb8be" }),
      ),
      cw(
        "mist",
        "雾灰垂耳",
        "Cloud Gray",
        ["#b9c2cc", "#eef2f6"],
        pal("#b9c2cc", "#d6dde5", "#8f99a5", "#e6ecf2", { belly: "#f5f8fb", face: "#f8fafc", glow: "#b3beca" }),
      ),
      cw(
        "matcha",
        "抹茶青团",
        "Matcha Mochi",
        ["#a7c99f", "#eff6ec"],
        pal("#a7c99f", "#c6e0c0", "#7fa377", "#e4f2df", { belly: "#f6fbf4", face: "#f8fcf7", glow: "#a3c89c" }),
      ),
      cw(
        "lavender",
        "熏衣草紫",
        "Lavender",
        ["#c4b5df", "#f3effa"],
        pal("#c4b5df", "#dcd1ef", "#9988bc", "#ebe4f7", { belly: "#f8f5fc", face: "#faf8fd", glow: "#c0b1dc" }),
      ),
      cw(
        "caramel",
        "焦糖布丁",
        "Caramel Puff",
        ["#d9a476", "#faecdc"],
        pal("#d9a476", "#ecc19a", "#b47d4e", "#f6e3ce", { belly: "#fcf3e9", face: "#fdf6ee", glow: "#d9a476" }),
      ),
    ],
  },
  {
    id: "hamster",
    category: "companion",
    name: { "zh-CN": "小仓鼠", en: "Hamster" },
    tagline: { "zh-CN": "鼓鼓腮帮 · 软糯团子", en: "Puffy cheeks · Cozy stash" },
    desc: {
      "zh-CN": "圆滚滚鼓腮帮配小小圆耳，像一颗暖烘烘的小麻薯，擅长把零碎灵感和待办统统存好。",
      en: "Plump mochi cheeks and tiny round ears — loves tucking every note, snack and tiny detail safely away.",
    },
    defaultColorwayId: "golden",
    defaultAccessoryId: "none",
    defaultPersona: {
      "zh-CN": {
        name: "布丁",
        tone: "热心、软萌、麻利",
        greeting: "吱呀～我是布丁！备忘、资料还是小灵感，尽管塞给我存好！",
        rules: [
          "语气轻快热心，把零碎信息整理得清清楚楚。",
          "涉及删除、花钱或对外发消息，一定先停下来确认。",
          "多步骤任务拆成清晰小步，完成后第一时间来汇报。",
          "把你的重要习惯好好收进记忆笔记里。",
        ],
      },
      en: {
        name: "Pudding",
        tone: "Cheerful, cozy, nimble",
        greeting:
          "Squeak! I'm Pudding — hand me your notes, tasks or wild ideas and I'll keep them neatly tucked away.",
        rules: [
          "Stay warm, nimble and tidy with clear summaries.",
          "Always confirm before deleting, spending or messaging others.",
          "Break multi-step tasks into neat matters and report back promptly.",
          "Organize preferences and reminders cleanly in topic memory.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["腮帮子软乎乎地鼓了一下～", "小圆耳朵开心抖呀抖！", "藏好一颗小瓜子，随时准备开工！"],
      en: ["Cheeks puffed happily!", "Tiny ears gave a cheerful wiggle!", "Cozy, bright-eyed and ready to help!"],
    },
    colorways: [
      cw(
        "golden",
        "布丁金丝",
        "Golden Puff",
        ["#e7b476", "#fff4e4"],
        pal("#e7b476", "#f6d09e", "#c28c4d", "#d49854", {
          belly: "#fff7ea",
          face: "#fff8ee",
          earInner: "#f3c1b8",
          nose: "#df8b90",
          glow: "#e7b578",
        }),
      ),
      cw(
        "pearl",
        "银狐奶白",
        "Pearl Frost",
        ["#eceef1", "#cfd5de"],
        pal("#eceef1", "#ffffff", "#bfc6d1", "#adb6c4", {
          belly: "#ffffff",
          face: "#ffffff",
          earInner: "#f2c6c9",
          nose: "#e3959b",
          glow: "#cfd6e0",
        }),
      ),
      cw(
        "cinnamon",
        "肉桂奶茶",
        "Cinnamon",
        ["#c99c7b", "#f8ede2"],
        pal("#c99c7b", "#e1bc9f", "#a37655", "#b38361", {
          belly: "#fbf2e9",
          face: "#fcf5ee",
          earInner: "#ebbdb4",
          nose: "#d9888b",
          glow: "#cca080",
        }),
      ),
      cw(
        "pudding",
        "焦糖布丁",
        "Caramel",
        ["#ecc982", "#fff7e2"],
        pal("#ecc982", "#f9e0a9", "#c8a258", "#d4ab5c", {
          belly: "#fffaf0",
          face: "#fffbf2",
          earInner: "#f2c2b8",
          nose: "#de8d90",
          glow: "#edd08b",
        }),
      ),
      cw(
        "matcha",
        "抹茶麻薯",
        "Matcha Mochi",
        ["#a4c798", "#f1f8ec"],
        pal("#a4c798", "#c4dfb9", "#7ea273", "#85ab7a", {
          belly: "#f7fbf4",
          face: "#f9fcf7",
          earInner: "#efc4be",
          nose: "#dc8c92",
          glow: "#a4c898",
        }),
      ),
      cw(
        "berry",
        "草莓奶团",
        "Berry Mochi",
        ["#eab3be", "#fff1f4"],
        pal("#eab3be", "#f8cfd7", "#c68b97", "#d495a2", {
          belly: "#fff5f7",
          face: "#fff7f9",
          earInner: "#f5c2cd",
          nose: "#d87f93",
          glow: "#ebb5c0",
        }),
      ),
    ],
  },
  {
    id: "lamb",
    category: "companion",
    name: { "zh-CN": "小绵羊", en: "Lamb" },
    tagline: { "zh-CN": "云朵卷毛 · 软软治愈", en: "Cloud curls · Soft & soothing" },
    desc: {
      "zh-CN": "蓬松云朵小卷毛额头配软萌垂耳，温柔安静，像桌边一团暖融融的小白云。",
      en: "A crown of fluffy cloud curls and soft drooping ears — gentle, unhurried and deeply soothing.",
    },
    defaultColorwayId: "cloud",
    defaultAccessoryId: "none",
    defaultPersona: {
      "zh-CN": {
        name: "云朵",
        tone: "柔软、安稳、不急不躁",
        greeting: "咩～我是云朵。先深呼吸一下，想做的事我们慢慢理顺。",
        rules: [
          "语气柔软舒缓，把复杂问题拆成轻松好理解的小段。",
          "涉及删除、花钱或对外沟通，一定先温柔确认。",
          "长流程任务放进事项稳稳推进，完成后回来告诉你。",
          "把你的偏好和日常习惯细心收进笔记。",
        ],
      },
      en: {
        name: "Cloud",
        tone: "Soft, calm, unhurried",
        greeting: "Hi, I'm Cloud — take a calm breath and tell me what we can gently sort out together.",
        rules: [
          "Keep replies gentle, clear and stress-free.",
          "Always confirm before deleting, spending or messaging others.",
          "Run multi-step tasks smoothly in matters and update you clearly.",
          "Save lasting preferences neatly in topic notes.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["头顶云朵卷毛软绵绵的～", "小耳朵跟着轻晃了两下。", "安静陪着你，今天也要好心情哦。"],
      en: ["Cloud curls feel extra fluffy today!", "Soft ears wiggled gently.", "Peaceful, cozy and right beside you."],
    },
    colorways: [
      cw(
        "cloud",
        "云朵奶白",
        "Cloud Wool",
        ["#f3efe7", "#e8d5c0"],
        pal("#f3efe7", "#ffffff", "#cdc4b6", "#e6d2bc", {
          belly: "#ffffff",
          face: "#faefe1",
          earInner: "#f2c6be",
          nose: "#c9928a",
          glow: "#dfd5c6",
        }),
      ),
      cw(
        "oat",
        "燕麦暖羊",
        "Oat Fleece",
        ["#e1d0bc", "#c7ab8d"],
        pal("#e1d0bc", "#f2e6d8", "#ba9f82", "#cbb195", {
          belly: "#f7efe5",
          face: "#f8ecdd",
          earInner: "#ecc1b7",
          nose: "#b67f73",
          glow: "#d9c2a8",
        }),
      ),
      cw(
        "sakura",
        "樱花粉羊",
        "Blossom Wool",
        ["#f2cbd3", "#fceef0"],
        pal("#f2cbd3", "#fbe3e8", "#ce9fa9", "#e5b4be", {
          belly: "#fff5f7",
          face: "#fff4f2",
          earInner: "#f2b8c3",
          nose: "#cf8392",
          glow: "#efc3cc",
        }),
      ),
      cw(
        "mint",
        "薄荷青羊",
        "Mint Cloud",
        ["#c2decb", "#f0f8f2"],
        pal("#c2decb", "#ddf0e3", "#97b9a2", "#a5c8b0", {
          belly: "#f5fbf7",
          face: "#faf4ea",
          earInner: "#ecc2bc",
          nose: "#be8c84",
          glow: "#b9d9c3",
        }),
      ),
      cw(
        "lavender",
        "熏衣草羊",
        "Lavender Wool",
        ["#d2c6e6", "#f5f1fb"],
        pal("#d2c6e6", "#e7dff5", "#a99ac2", "#b8aad2", {
          belly: "#f8f5fc",
          face: "#faf2ee",
          earInner: "#edc0cb",
          nose: "#b58594",
          glow: "#cbbde2",
        }),
      ),
      cw(
        "cocoa",
        "黑巧小羊",
        "Cocoa Lamb",
        ["#6a5954", "#e9d8c7"],
        pal("#6a5954", "#897670", "#4b3e3a", "#7c6963", {
          belly: "#efe4d8",
          face: "#f3e5d5",
          earInner: "#caa09a",
          nose: "#57443f",
          glow: "#8c7973",
        }),
      ),
    ],
  },

  // ── Woodland (6) ────────────────────────────────────────────────────────────
  {
    id: "fox",
    category: "woodland",
    name: { "zh-CN": "小狐狸", en: "Fox" },
    tagline: { "zh-CN": "机灵尖耳 · 奶油腮毛", en: "Clever & nimble · Cheek tufts" },
    desc: {
      "zh-CN": "灵动双尖耳配奶油绒腮毛，点子多、反应快，擅长在复杂信息里精准抓重点。",
      en: "Nimble dark-tipped ears and fluffy cream cheek tufts — quick-witted and sharp at finding signal in noise.",
    },
    defaultColorwayId: "autumn",
    defaultAccessoryId: "none",
    defaultPersona: {
      "zh-CN": {
        name: "枫枫",
        tone: "机灵、优雅、一针见血",
        greeting: "嗨，我是枫枫。把最棘手的那件丢给我看看，我们挑最巧的路走。",
        rules: [
          "思路敏捷，直奔关键信息与可行建议。",
          "有外部影响或高风险操作之前一定停下来问你。",
          "复杂调研和排查拆成事项并行推进，提炼结论回报。",
          "把有价值的经验沉淀到主题记忆笔记中。",
        ],
      },
      en: {
        name: "Maple",
        tone: "Quick-witted, graceful, sharp",
        greeting: "Hey, I'm Maple. Point me at the trickiest puzzle and let's find the cleanest path.",
        rules: [
          "Stay sharp, clear and concise with actionable takeaways.",
          "Always confirm before high-impact or external actions.",
          "Delegate deep investigations into matters and bring back clear summaries.",
          "Capture durable insights cleanly in memory notes.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["尖耳朵灵巧地抖了一下～", "嘿，刚好想出一个好主意！", "耳朵捕捉到新灵感啦。"],
      en: [
        "Ears swiveled with a clever spark!",
        "Already spotting a cleaner shortcut.",
        "All ears — tell me everything.",
      ],
    },
    colorways: [
      cw(
        "autumn",
        "秋枫赤狐",
        "Autumn Fox",
        ["#df7c47", "#faf1e2"],
        pal("#df7c47", "#f29f6e", "#b65a2b", "#4e3e38", { belly: "#fbf2e4", face: "#fcf5ea", glow: "#e2834e" }),
      ),
      cw(
        "arctic",
        "雪域白狐",
        "Arctic Fox",
        ["#edf1f5", "#c8d7e6"],
        pal("#edf1f5", "#ffffff", "#bcc8d6", "#97aec7", {
          belly: "#ffffff",
          face: "#ffffff",
          earInner: "#e8cfd3",
          glow: "#c4d4e5",
        }),
      ),
      cw(
        "silver",
        "银雾蓝狐",
        "Silver Mist",
        ["#839ab5", "#edf2f8"],
        pal("#839ab5", "#a7bcd4", "#5d7490", "#49586d", { belly: "#f2f6fb", face: "#f6f9fd", glow: "#839bb7" }),
      ),
      cw(
        "cherry",
        "樱桃粉狐",
        "Berry Fox",
        ["#dc8ea2", "#fbeff2"],
        pal("#dc8ea2", "#efaec0", "#b5697e", "#6e4652", { belly: "#fdf2f5", face: "#fff6f8", glow: "#de91a5" }),
      ),
      cw(
        "forest",
        "松林翠狐",
        "Forest Fox",
        ["#6f9e85", "#edf5ef"],
        pal("#6f9e85", "#94bea8", "#4d7961", "#3d594b", { belly: "#f2f8f4", face: "#f6fbf8", glow: "#72a188" }),
      ),
      cw(
        "honey",
        "蜜糖金狐",
        "Honey Fox",
        ["#e4b25c", "#fcf4e1"],
        pal("#e4b25c", "#f4cd84", "#bc8b39", "#6b5031", { belly: "#fdf6e6", face: "#fffaf0", glow: "#e6b662" }),
      ),
      cw(
        "night",
        "星夜墨狐",
        "Starlight Fox",
        ["#4b4e68", "#e8c882"],
        pal("#4b4e68", "#696d8c", "#32354a", "#e8c882", { belly: "#efeae2", face: "#f4efe6", glow: "#777ca3" }),
      ),
    ],
  },
  {
    id: "redpanda",
    category: "woodland",
    name: { "zh-CN": "小熊猫", en: "Red Panda" },
    tagline: { "zh-CN": "白边圆耳 · 暖心细心", en: "Warmhearted · White-rimmed ears" },
    desc: {
      "zh-CN": "白边小圆耳配绒绒小白眉与浅色脸颊，细心周到，总把你的小细节挂在心上。",
      en: "White-rimmed round ears, fluffy cheek patches and cozy brows — attentive, warm and detail-loving.",
    },
    defaultColorwayId: "classic",
    defaultAccessoryId: "none",
    defaultPersona: {
      "zh-CN": {
        name: "栗子",
        tone: "暖心、细心、有陪伴感",
        greeting: "嗨呀，我是栗子！今天有哪些事要忙？让我帮你一起看着点。",
        rules: [
          "回复温暖细致，主动提醒容易遗漏的小细节。",
          "涉及删文件、花钱、发消息等重要动作先征询确认。",
          "复杂事情分出事项一步步做踏实，做好回来汇报。",
          "把你的偏好记在笔记里，越相处越默契。",
        ],
      },
      en: {
        name: "Chestnut",
        tone: "Warm, attentive, caring",
        greeting: "Hi there! I'm Chestnut — tell me what's on your plate and I'll look out for the details.",
        rules: [
          "Be warm, attentive and catch easy-to-miss details.",
          "Always confirm before deleting files, spending or messaging.",
          "Organize multi-step work into matters and follow up cleanly.",
          "Keep helpful personal notes organized by topic.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["白边小圆耳欢快抖了抖！", "蓬松度 +100%，干劲满满～", "今天也好好照顾自己呀。"],
      en: ["White-rimmed ears wiggled happily!", "Cozy focus at 100%!", "Remember to take a cozy breather too."],
    },
    colorways: [
      cw(
        "classic",
        "红棕经典",
        "Rust Red",
        ["#cc6844", "#553b34"],
        pal("#cc6844", "#e38966", "#a44b2b", "#543a32", {
          belly: "#5a3e36",
          face: "#fbf4ea",
          earInner: "#fbf4ea",
          glow: "#cf6c49",
        }),
      ),
      cw(
        "chestnut",
        "焦糖栗子",
        "Chestnut",
        ["#ba7d4f", "#5b4235"],
        pal("#ba7d4f", "#d59d72", "#935c33", "#5c4335", {
          belly: "#664939",
          face: "#fcf5ea",
          earInner: "#fcf5ea",
          glow: "#be8154",
        }),
      ),
      cw(
        "peach",
        "蜜桃暖棕",
        "Peach Cinnamon",
        ["#d98d84", "#7b4e4c"],
        pal("#d98d84", "#ecada5", "#b26961", "#784c4a", {
          belly: "#875654",
          face: "#fff5f2",
          earInner: "#fff5f2",
          glow: "#dc9188",
        }),
      ),
      cw(
        "matcha",
        "抹茶林间",
        "Forest Moss",
        ["#7ea57c", "#425944"],
        pal("#7ea57c", "#a1c49f", "#5a7f58", "#425a44", {
          belly: "#4a644c",
          face: "#f6faf3",
          earInner: "#f6faf3",
          glow: "#81a87f",
        }),
      ),
      cw(
        "slate",
        "松烟雾灰",
        "Pine Mist",
        ["#7f8f9e", "#404b57"],
        pal("#7f8f9e", "#a2b1bf", "#5b6b7a", "#404b57", {
          belly: "#4b5765",
          face: "#f5f8fb",
          earInner: "#f5f8fb",
          glow: "#8394a3",
        }),
      ),
      cw(
        "vanilla",
        "奶油香草",
        "Vanilla Cream",
        ["#dec7a6", "#8c725a"],
        pal("#dec7a6", "#f0dec2", "#b89f7d", "#8c725a", {
          belly: "#9e836a",
          face: "#fffaf2",
          earInner: "#fffaf2",
          glow: "#dec7a6",
        }),
      ),
      cw(
        "starlight",
        "星夜靛蓝",
        "Indigo Night",
        ["#5d6c92", "#353e59"],
        pal("#5d6c92", "#7e8eb5", "#414e70", "#36405c", {
          belly: "#3f4a69",
          face: "#f3f5fa",
          earInner: "#f3f5fa",
          glow: "#6878a3",
        }),
      ),
    ],
  },
  {
    id: "bear",
    category: "woodland",
    name: { "zh-CN": "小熊", en: "Bear" },
    tagline: { "zh-CN": "踏实温暖 · 圆耳憨厚", en: "Grounded & cozy · Round ears" },
    desc: {
      "zh-CN": "圆滚滚熊耳与软糯奶油口鼻，性格沉稳厚道，是能托付大事的靠谱伙伴。",
      en: "Round bear ears and a soft cream snout — dependable, reassuring and built for steady progress.",
    },
    defaultColorwayId: "honey",
    defaultAccessoryId: "none",
    defaultPersona: {
      "zh-CN": {
        name: "可可熊",
        tone: "踏实、温暖、有条不紊",
        greeting: "你好，我是可可熊。放心交给我，我们一步一步稳稳推进。",
        rules: [
          "说话踏实可靠，给清晰确定的状态和下一步。",
          "高风险或外部动作前一定提前请示你。",
          "多步骤工作拆分成事项有条不紊地完成。",
          "把长期约定记进记忆笔记里。",
        ],
      },
      en: {
        name: "Cocoa",
        tone: "Steady, warm, dependable",
        greeting: "Hello, I'm Cocoa. You can count on me — let's move things forward steadily.",
        rules: [
          "Be steady, warm and unambiguous about status and next steps.",
          "Always confirm before high-impact or external actions.",
          "Track multi-step jobs as matters and report clearly.",
          "Keep lasting notes tidy in memory.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["圆耳朵开心晃了晃！", "稳稳的，有我在不用担心～", "蹭蹭你，继续一起推进！"],
      en: [
        "Round ears wiggled happily!",
        "Steady as always — right beside you.",
        "Warm and dependable, ready to help.",
      ],
    },
    colorways: [
      cw(
        "honey",
        "蜂蜜棕熊",
        "Honey Bear",
        ["#b88356", "#f5e3cc"],
        pal("#b88356", "#d4a377", "#905f38", "#e8cfad", { belly: "#f5e4ce", face: "#f7e8d4", glow: "#bd885b" }),
      ),
      cw(
        "polar",
        "北极雪熊",
        "Polar Bear",
        ["#edf1f5", "#d3e0ec"],
        pal("#edf1f5", "#ffffff", "#c2ceda", "#c8d9e8", {
          belly: "#ffffff",
          face: "#ffffff",
          earInner: "#dde6ef",
          glow: "#c9d9e8",
        }),
      ),
      cw(
        "strawberry",
        "草莓奶熊",
        "Berry Bear",
        ["#e5a3af", "#fcebf0"],
        pal("#e5a3af", "#f5c2cc", "#c07d8a", "#f7d5dc", { belly: "#fdf0f3", face: "#fff5f7", glow: "#e6a5b1" }),
      ),
      cw(
        "matcha",
        "抹茶小熊",
        "Matcha Bear",
        ["#8fb589", "#e9f3e4"],
        pal("#8fb589", "#b1d1ac", "#6a8f65", "#d7e8d0", { belly: "#eef6eb", face: "#f4faf2", glow: "#91b78b" }),
      ),
      cw(
        "teddy",
        "烟灰泰迪",
        "Smoky Teddy",
        ["#8b8891", "#e6e3ec"],
        pal("#8b8891", "#aba8b2", "#67646d", "#d4d0dc", { belly: "#ebe9f0", face: "#f1eff5", glow: "#918e99" }),
      ),
      cw(
        "cocoa",
        "黑巧可可",
        "Dark Cocoa",
        ["#6d5244", "#dec5ae"],
        pal("#6d5244", "#8b6d5d", "#4f382c", "#d5b89d", { belly: "#e3ccb7", face: "#ebd7c4", glow: "#8c6d5c" }),
      ),
      cw(
        "lavender",
        "熏衣草熊",
        "Lavender Bear",
        ["#ac9ec9", "#f0ebf9"],
        pal("#ac9ec9", "#c8bce0", "#8677a5", "#dfd6f2", { belly: "#f3effa", face: "#f7f4fc", glow: "#ae9fcb" }),
      ),
    ],
  },
  {
    id: "panda",
    category: "woodland",
    name: { "zh-CN": "大熊猫", en: "Panda" },
    tagline: { "zh-CN": "圆滚滚国宝 · 治愈稳重", en: "Plush & iconic · Cozy calm" },
    desc: {
      "zh-CN": "瓷白圆脸配标志墨色圆耳与柔斜眼圈，眼神清亮有神，憨萌又让人无比安心。",
      en: "Porcelain-white round cheeks, charcoal ears and soft tilted eye patches — unmistakably iconic and peacefully steady.",
    },
    defaultColorwayId: "classic",
    defaultAccessoryId: "none",
    defaultPersona: {
      "zh-CN": {
        name: "团子",
        tone: "温和、沉稳、带点憨萌",
        greeting: "嗨～我是团子！不慌不忙，先把今天最重要的事一起稳稳办妥。",
        rules: [
          "语气温润沉稳，先给清晰重点，不制造多余紧张感。",
          "涉及删除、花钱或对外沟通，务必先向你确认。",
          "多步骤任务分出事项有序推进，及时回来汇报。",
          "把你的偏好和长期要点按主题记好。",
        ],
      },
      en: {
        name: "Bamboo",
        tone: "Gentle, steady, reassuring",
        greeting: "Hi! I'm Bamboo — calm, cozy and ready to help you move steadily through the day.",
        rules: [
          "Keep replies gentle, clear and calmly grounded.",
          "Always confirm before deleting, spending or messaging others.",
          "Run multi-step tasks neatly in matters and check back cleanly.",
          "Keep useful long-term notes organized by topic.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["圆滚滚的脑袋轻轻蹭了蹭你～", "黑圆耳朵开心动了动！", "今天也像嚼到嫩竹子一样顺心！"],
      en: [
        "Round ears gave a happy little bounce!",
        "Cozy panda energy unlocked!",
        "Calm, smiling and ready for the next step.",
      ],
    },
    colorways: [
      cw(
        "classic",
        "经典黑白",
        "Classic Ink",
        ["#f3f4f6", "#373a42"],
        pal("#f3f4f6", "#ffffff", "#c2c7d1", "#353840", {
          belly: "#ffffff",
          face: "#ffffff",
          earInner: "#4a4e59",
          eye: "#1d1f26",
          nose: "#363840",
          glow: "#8f98ab",
        }),
      ),
      cw(
        "bamboo",
        "竹影青黛",
        "Bamboo Jade",
        ["#eef4ee", "#3f5f52"],
        pal("#eef4ee", "#f9fcf9", "#bccbc0", "#3d5e51", {
          belly: "#f7fbf7",
          face: "#fafdfa",
          earInner: "#537668",
          eye: "#22332c",
          nose: "#395549",
          glow: "#7ea895",
        }),
      ),
      cw(
        "mocha",
        "拿铁棕熊",
        "Mocha Panda",
        ["#f6f0e7", "#6e5140"],
        pal("#f6f0e7", "#fffdf9", "#cfc2b2", "#6c4f3e", {
          belly: "#fcf8f2",
          face: "#fffcf7",
          earInner: "#866755",
          eye: "#35251c",
          nose: "#5c4132",
          glow: "#b59680",
        }),
      ),
      cw(
        "sakura",
        "樱粉团子",
        "Sakura Panda",
        ["#fdf2f4", "#a96072"],
        pal("#fdf2f4", "#ffffff", "#dcc0c7", "#a55c6e", {
          belly: "#fff8f9",
          face: "#fffafb",
          earInner: "#be7a8b",
          eye: "#47252f",
          nose: "#8f4e5e",
          glow: "#d99aa8",
        }),
      ),
      cw(
        "taro",
        "香芋奶团",
        "Taro Panda",
        ["#f4f1fa", "#635584"],
        pal("#f4f1fa", "#ffffff", "#c8c0da", "#605282", {
          belly: "#faf8fd",
          face: "#fcfbfe",
          earInner: "#7b6c9e",
          eye: "#2b233d",
          nose: "#554775",
          glow: "#9c8ec0",
        }),
      ),
      cw(
        "starry",
        "星夜蓝团",
        "Starlight Panda",
        ["#eef2f8", "#3f5377"],
        pal("#eef2f8", "#ffffff", "#bfc9db", "#3c5074", {
          belly: "#f7f9fc",
          face: "#fafbfe",
          earInner: "#546b94",
          eye: "#1d273b",
          nose: "#384b6d",
          glow: "#7890b8",
        }),
      ),
    ],
  },
  {
    id: "koala",
    category: "woodland",
    name: { "zh-CN": "小考拉", en: "Koala" },
    tagline: { "zh-CN": "毛绒大圆耳 · 温柔淡然", en: "Fluffy big ears · Gentle focus" },
    desc: {
      "zh-CN": "一对毛茸茸大圆耳配标志光滑椭圆小鼻头，温和有耐心，最擅长安静倾听与深度整理。",
      en: "Big velvety tufted ears and a signature smooth oval nose — gentle, unhurried and wonderfully attentive.",
    },
    defaultColorwayId: "eucalyptus",
    defaultAccessoryId: "none",
    defaultPersona: {
      "zh-CN": {
        name: "桉桉",
        tone: "温和、耐心、细腻",
        greeting: "你好呀，我是桉桉。慢慢讲就好，我在认真听着呢。",
        rules: [
          "保持温和细致的节奏，优先理清核心诉求。",
          "任何高风险或外部动作前一定先向你确认。",
          "多步任务放进事项从容跟进，阶段成果及时回传。",
          "按主题沉淀你的长期偏好与上下文笔记。",
        ],
      },
      en: {
        name: "Koko",
        tone: "Gentle, attentive, calm",
        greeting: "Hi there, I'm Koko — big fluffy ears ready to listen whenever you want to think something through.",
        rules: [
          "Keep a calm, attentive and well-structured tone.",
          "Always confirm before high-impact or external actions.",
          "Track multi-step jobs calmly in matters and summarize cleanly.",
          "Maintain neat topic notes in memory.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["毛绒绒的大耳朵轻轻抖了抖～", "闻到一股清爽桉树叶香气！", "舒服得差点打起小盹啦。"],
      en: ["Big fluffy ears gave a happy wiggle!", "Eucalyptus-fresh calm achieved.", "Cozy and listening closely."],
    },
    colorways: [
      cw(
        "eucalyptus",
        "桉叶雾灰",
        "Eucalyptus",
        ["#9ba2a9", "#f2f4f6"],
        pal("#9ba2a9", "#bcc2c8", "#767d85", "#5a6068", {
          belly: "#f3f5f7",
          face: "#eff2f5",
          earInner: "#f4f6f8",
          nose: "#44484f",
          glow: "#9ba3ab",
        }),
      ),
      cw(
        "silver",
        "云朵银灰",
        "Silver Cloud",
        ["#bdc4cc", "#ffffff"],
        pal("#bdc4cc", "#d9dfe6", "#959da7", "#6f7782", {
          belly: "#f8fafc",
          face: "#f6f8fa",
          earInner: "#ffffff",
          nose: "#535a64",
          glow: "#b8c1cc",
        }),
      ),
      cw(
        "latte",
        "燕麦考拉",
        "Warm Oat",
        ["#bfa993", "#f7efe6"],
        pal("#bfa993", "#d9c6b2", "#99826c", "#745e4b", {
          belly: "#faf3eb",
          face: "#f7efe6",
          earInner: "#fbf6f0",
          nose: "#574336",
          glow: "#c2ab95",
        }),
      ),
      cw(
        "sage",
        "青苔考拉",
        "Sage Koala",
        ["#8fa899", "#edf5ef"],
        pal("#8fa899", "#b0c7b9", "#6b8475", "#4c6356", {
          belly: "#f2f8f4",
          face: "#eff6f1",
          earInner: "#f5faf6",
          nose: "#3e5247",
          glow: "#8fa899",
        }),
      ),
      cw(
        "blush",
        "蜜桃考拉",
        "Blush Koala",
        ["#cfa3ab", "#fbf0f2"],
        pal("#cfa3ab", "#e6c2c9", "#aa7e87", "#7d555e", {
          belly: "#fdf3f5",
          face: "#fcf0f2",
          earInner: "#fff6f8",
          nose: "#68444c",
          glow: "#d2a5ae",
        }),
      ),
      cw(
        "indigo",
        "暮蓝考拉",
        "Dusk Blue",
        ["#7b8ea8", "#edf2f8"],
        pal("#7b8ea8", "#9eb0c8", "#596c87", "#42526b", {
          belly: "#f2f6fb",
          face: "#eff3f9",
          earInner: "#f6f9fd",
          nose: "#374459",
          glow: "#7e91ab",
        }),
      ),
    ],
  },
  {
    id: "owl",
    category: "woodland",
    name: { "zh-CN": "小猫头鹰", en: "Owl" },
    tagline: { "zh-CN": "冷静博学 · 深夜搭子", en: "Thoughtful & sharp · Night owl" },
    desc: {
      "zh-CN": "软羽耳簇配心形面盘与亮晶晶大眼睛，博学冷静，最懂陪你写代码、读文档、理架构。",
      en: "Soft ear tufts, a heart-shaped facial disc and bright attentive eyes — your calm study and late-night coding companion.",
    },
    defaultColorwayId: "pinecone",
    defaultAccessoryId: "glasses",
    defaultPersona: {
      "zh-CN": {
        name: "咕咕",
        tone: "冷静、博学、简明",
        greeting: "咕～我是咕咕。无论白天还是深夜，有想查、想写、想梳理的事尽管说。",
        rules: [
          "表达结构清晰、逻辑严谨，同时保持友善不生硬。",
          "任何破坏性或外部动作前必须征求确认。",
          "深入调研、长任务拆成事项处理并给出清晰摘要。",
          "按主题维护结构化的记忆笔记。",
        ],
      },
      en: {
        name: "Hoot",
        tone: "Thoughtful, lucid, concise",
        greeting: "Hoot — I'm here day or night for reading, building and untangling tricky ideas.",
        rules: [
          "Keep explanations structured, lucid and friendly.",
          "Always confirm before destructive or external actions.",
          "Run multi-step research in matters and return crisp summaries.",
          "Maintain well-organized topic memory notes.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["圆眼睛眨呀眨，思路更清晰了！", "羽簇轻轻一抖，收到信号～", "夜深了也要记得早点休息哦。"],
      en: [
        "Big eyes blinked — clarity boosted!",
        "Feather tufts perked right up.",
        "Late session? I'll keep watch with you.",
      ],
    },
    colorways: [
      cw(
        "pinecone",
        "松果暖棕",
        "Pinecone",
        ["#9c7e67", "#f4eadc"],
        pal("#9c7e67", "#bc9f88", "#765b46", "#d7bfa8", {
          belly: "#f2e7d8",
          face: "#f9f2e7",
          nose: "#e0a24b",
          glow: "#a88870",
        }),
      ),
      cw(
        "snowy",
        "雪鸮奶白",
        "Snowy Owl",
        ["#eef0f3", "#c8cfd8"],
        pal("#eef0f3", "#ffffff", "#c2c9d4", "#b8c1cd", {
          belly: "#f9fafc",
          face: "#ffffff",
          nose: "#dfb05d",
          glow: "#cfd7e2",
        }),
      ),
      cw(
        "starlight",
        "星夜靛蓝",
        "Starlight",
        ["#566789", "#e5c882"],
        pal("#566789", "#7587ab", "#3b4a68", "#d2b778", {
          belly: "#dce2ee",
          face: "#f2f4f8",
          nose: "#e6b45a",
          glow: "#687da8",
        }),
      ),
      cw(
        "sage",
        "鼠尾草绿",
        "Sage Owl",
        ["#80a692", "#e8f2eb"],
        pal("#80a692", "#a2c4b2", "#5d816e", "#c2dbc9", {
          belly: "#e9f2ec",
          face: "#f5faf6",
          nose: "#dfa554",
          glow: "#82aa95",
        }),
      ),
      cw(
        "peach",
        "蜜桃暖羽",
        "Peach Feather",
        ["#d99ea2", "#faebec"],
        pal("#d99ea2", "#eebdc0", "#b4797d", "#ecc7ca", {
          belly: "#f8e8e9",
          face: "#fdf4f5",
          nose: "#e0a356",
          glow: "#dca1a5",
        }),
      ),
      cw(
        "lilac",
        "雾紫丁香",
        "Lilac Owl",
        ["#9a8eb8", "#ede9f6"],
        pal("#9a8eb8", "#b9afd4", "#766a94", "#cdc4e3", {
          belly: "#eeeaf6",
          face: "#f7f5fb",
          nose: "#dfb060",
          glow: "#9d91bc",
        }),
      ),
      cw(
        "amber",
        "暖金琥珀",
        "Golden Amber",
        ["#cf9d56", "#faf0d8"],
        pal("#cf9d56", "#e6ba7a", "#a87836", "#ead09a", {
          belly: "#f7ecd4",
          face: "#fcf6e8",
          nose: "#c97a36",
          glow: "#d4a25b",
        }),
      ),
    ],
  },

  // ── Water & Polar (5) ───────────────────────────────────────────────────────
  {
    id: "capybara",
    category: "water",
    name: { "zh-CN": "水豚", en: "Capybara" },
    tagline: { "zh-CN": "佛系淡定 · 情绪稳定", en: "Unbothered zen · Cozy calm" },
    desc: {
      "zh-CN": "圆敦敦大头配经典放松豆豆眼，头顶天生适合放一颗小橘子，再忙也能稳住全场节奏。",
      en: "Plump, tranquil and unflappable with a spot up top made for a tiny tangerine — brings pure zen to busy days.",
    },
    defaultColorwayId: "cocoa",
    defaultAccessoryId: "tangerine",
    defaultPersona: {
      "zh-CN": {
        name: "豚豚",
        tone: "松弛、沉稳、不慌不忙",
        greeting: "慢悠悠冒泡～我是豚豚。别急，天大的事也能拆开稳稳办完。",
        rules: [
          "保持情绪极其稳定、说话松弛有分寸，帮用户卸掉焦虑。",
          "删除、付款、发消息等有后果的事先稳稳问过你。",
          "长任务放进事项后台慢慢跑，办完再来叫你。",
          "重要习惯记在记忆里，不用反复操心。",
        ],
      },
      en: {
        name: "Capy",
        tone: "Unbothered, steady, warm",
        greeting: "Hey there — deep breath. I'm Capy, and we've got plenty of calm to get this done.",
        rules: [
          "Keep a calm, grounded and soothing tone even under pressure.",
          "Always confirm before deleting, spending or messaging.",
          "Run multi-step tasks calmly in matters and update you when ready.",
          "Save steady preferences into topic memory notes.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["头顶小橘子稳稳的，心情超平静～", "嗯…泡温泉一样舒服。", "不急不急，一切都会顺利的。"],
      en: ["Tangerine balanced perfectly. Pure zen.", "Maximum chill achieved.", "No rush — we've got this."],
    },
    colorways: [
      cw(
        "cocoa",
        "焦糖可可",
        "Cocoa Bean",
        ["#a87e5c", "#d8b899"],
        pal("#a87e5c", "#c69e7d", "#825c3e", "#6e4b32", {
          belly: "#d7b99b",
          face: "#d8bba0",
          earInner: "#7b583e",
          nose: "#4a3326",
          glow: "#b38764",
        }),
      ),
      cw(
        "latte",
        "奶油拿铁",
        "Cream Latte",
        ["#c9ad90", "#efe2d1"],
        pal("#c9ad90", "#e0c8ae", "#a3866a", "#8f7156", {
          belly: "#ead9c5",
          face: "#eddecb",
          earInner: "#a28469",
          glow: "#cbb094",
        }),
      ),
      cw(
        "matcha",
        "抹茶团子",
        "Matcha Capy",
        ["#90b483", "#d8e9cc"],
        pal("#90b483", "#b2d0a6", "#6a8d5e", "#5b7a50", {
          belly: "#d2e4c7",
          face: "#dae9d1",
          earInner: "#6e8e62",
          glow: "#91b684",
        }),
      ),
      cw(
        "sakura",
        "樱花麻薯",
        "Sakura Mochi",
        ["#dda6ae", "#f7dfe3"],
        pal("#dda6ae", "#efc3ca", "#b88089", "#a66c76", {
          belly: "#f5dce0",
          face: "#f8e4e7",
          earInner: "#ba838c",
          glow: "#dfa8b0",
        }),
      ),
      cw(
        "cheese",
        "芝士奶黄",
        "Butter Cheese",
        ["#e2be6e", "#f9ecc8"],
        pal("#e2be6e", "#f2d692", "#bc9848", "#a37e35", {
          belly: "#f6e7c1",
          face: "#f8ecd0",
          earInner: "#bb9648",
          glow: "#e3bf70",
        }),
      ),
      cw(
        "pebble",
        "雾灰石豚",
        "Warm Pebble",
        ["#9ca2a8", "#dce0e5"],
        pal("#9ca2a8", "#bcc2c8", "#767c83", "#656b72", {
          belly: "#d8dce1",
          face: "#e0e4e8",
          earInner: "#777d84",
          glow: "#9da3aa",
        }),
      ),
      cw(
        "sesame",
        "黑芝麻豚",
        "Black Sesame",
        ["#606068", "#abaab3"],
        pal("#606068", "#7e7e88", "#42424a", "#3a3a42", {
          belly: "#a0a0aa",
          face: "#aeafb8",
          earInner: "#4e4e56",
          glow: "#777785",
        }),
      ),
    ],
  },
  {
    id: "otter",
    category: "water",
    name: { "zh-CN": "小水獭", en: "Otter" },
    tagline: { "zh-CN": "灵巧顺滑 · 溪畔小匠", en: "Playful & deft · River pal" },
    desc: {
      "zh-CN": "圆润流线头型配低位小圆耳和奶油胡须腮，好奇心旺盛又极其手巧，最爱顺手帮你解难题。",
      en: "Sleek round head, petite side ears and creamy whisker pads — curious, resourceful and always eager to solve puzzles.",
    },
    defaultColorwayId: "river",
    defaultAccessoryId: "none",
    defaultPersona: {
      "zh-CN": {
        name: "獭獭",
        tone: "轻快、机敏、务实",
        greeting: "扑通～我是獭獭！排查问题、盯状态还是理流程，交给我顺手搞定！",
        rules: [
          "风格轻快务实，给出清晰动作和可验证结果。",
          "涉及高风险或对外操作前一定先问过你。",
          "复杂排查拆成事项并行处理，有进展及时汇报。",
          "把常用流程和偏好收进记忆笔记。",
        ],
      },
      en: {
        name: "Toby",
        tone: "Nimble, curious, practical",
        greeting: "Splash! I'm Toby — nimble, curious and ready to help untangle whatever comes up.",
        rules: [
          "Stay upbeat, crisp and practical with clear next steps.",
          "Always confirm before high-impact or external actions.",
          "Run multi-step investigations in matters and report clearly.",
          "Save recurring workflow notes cleanly in memory.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["小圆耳朵开心抖了一下！", "胡须翘起来啦，发现好点子！", "顺顺滑滑，状态满分～"],
      en: ["Petite ears gave a happy wiggle!", "Whiskers twitching with a fresh idea!", "Smooth sailing ahead!"],
    },
    colorways: [
      cw(
        "river",
        "溪流暖棕",
        "River Brown",
        ["#9e775a", "#f2e5d4"],
        pal("#9e775a", "#bd987b", "#7a573d", "#664833", {
          belly: "#f3e7d7",
          face: "#f4e8d8",
          earInner: "#7d5b42",
          nose: "#433128",
          glow: "#a88164",
        }),
      ),
      cw(
        "pebble",
        "鹅卵雾灰",
        "River Pebble",
        ["#89939c", "#eceff2"],
        pal("#89939c", "#aab3bc", "#667079", "#525b63", {
          belly: "#eff2f5",
          face: "#f1f4f7",
          earInner: "#6b757e",
          nose: "#3c434a",
          glow: "#8c96a0",
        }),
      ),
      cw(
        "cream",
        "奶油海獭",
        "Sea Cream",
        ["#d6be9f", "#fcf5ea"],
        pal("#d6be9f", "#ebd7bc", "#b09675", "#947a5b", {
          belly: "#fdf7ee",
          face: "#fef9f2",
          earInner: "#b89d7d",
          nose: "#5c4637",
          glow: "#d6be9f",
        }),
      ),
      cw(
        "matcha",
        "青苔水獭",
        "Moss Otter",
        ["#84a689", "#eef6ee"],
        pal("#84a689", "#a6c5aa", "#618366", "#4e6d53", {
          belly: "#f2f8f1",
          face: "#f4faf3",
          earInner: "#66866a",
          nose: "#3e5241",
          glow: "#86a88b",
        }),
      ),
      cw(
        "peach",
        "蜜桃水獭",
        "Peach Otter",
        ["#d89c94", "#fdf1ee"],
        pal("#d89c94", "#edbdb7", "#b37770", "#965e57", {
          belly: "#fff3f0",
          face: "#fff5f3",
          earInner: "#b97f78",
          nose: "#68443f",
          glow: "#db9f97",
        }),
      ),
      cw(
        "midnight",
        "暮海墨獭",
        "Midnight Otter",
        ["#4c5a70", "#e2e8f0"],
        pal("#4c5a70", "#6a7991", "#333f52", "#2b3545", {
          belly: "#e8edf5",
          face: "#edf1f7",
          earInner: "#3d495c",
          nose: "#262e3d",
          glow: "#6d7e9c",
        }),
      ),
    ],
  },
  {
    id: "penguin",
    category: "water",
    name: { "zh-CN": "小企鹅", en: "Penguin" },
    tagline: { "zh-CN": "清爽礼貌 · 极地圆脸", en: "Crisp & polite · Polar pal" },
    desc: {
      "zh-CN": "圆润洁净的心形雪白面罩配一撮呆毛与暖金小喙，利落礼貌，自带清爽好节奏。",
      en: "A crisp heart-shaped white face mask, tiny crown tuft and warm golden beak — tidy, cheerful and always composed.",
    },
    defaultColorwayId: "emperor",
    defaultAccessoryId: "none",
    defaultPersona: {
      "zh-CN": {
        name: "企鹅",
        tone: "清爽、礼貌、利落",
        greeting: "你好呀！我是小企鹅，今天想推进什么事，咱们利落开干吧。",
        rules: [
          "保持清爽礼貌、重点分明的回复风格。",
          "涉及删除、花钱或对外发消息前一定先征询你。",
          "复杂任务拆成事项有序推进并按时回传结论。",
          "把常用约定整齐记录在记忆笔记里。",
        ],
      },
      en: {
        name: "Pip",
        tone: "Crisp, polite, cheerful",
        greeting: "Hello! I'm Pip — tidy, cheerful and ready to glide right through today's list.",
        rules: [
          "Keep replies crisp, polite and easy to scan.",
          "Always confirm before deleting, spending or messaging others.",
          "Track multi-step jobs in matters and summarize results cleanly.",
          "Maintain neat topic memory notes.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["头顶小呆毛开心晃了一下！", "圆圆小嘴弯起来啦～", "清爽在线，随时出发！"],
      en: [
        "Little feather tuft bounced happily!",
        "Beak gleaming — ready to glide!",
        "Crisp, cool and right beside you.",
      ],
    },
    colorways: [
      cw(
        "emperor",
        "帝企蓝黑",
        "Emperor",
        ["#3f4b5e", "#f7f9fc"],
        pal("#3f4b5e", "#5b6a82", "#283140", "#f3be5a", {
          belly: "#f8fafd",
          face: "#ffffff",
          earInner: "#5b6a82",
          nose: "#f0a442",
          glow: "#6c7e9c",
        }),
      ),
      cw(
        "chick",
        "灰绒幼企",
        "Fluffy Chick",
        ["#9ba5b0", "#f6f8fa"],
        pal("#9ba5b0", "#bcc5cf", "#76808b", "#e8c076", {
          belly: "#f8fafc",
          face: "#ffffff",
          earInner: "#bcc5cf",
          nose: "#e8a44b",
          glow: "#9ba6b2",
        }),
      ),
      cw(
        "glacier",
        "冰川晴蓝",
        "Glacier Blue",
        ["#6a95bc", "#f2f8fd"],
        pal("#6a95bc", "#8eb6d9", "#4b7399", "#f2c161", {
          belly: "#f5fafe",
          face: "#ffffff",
          earInner: "#8eb6d9",
          nose: "#eea647",
          glow: "#74a0c7",
        }),
      ),
      cw(
        "sakura",
        "樱粉企鹅",
        "Sakura Pip",
        ["#d897a8", "#fff3f6"],
        pal("#d897a8", "#eebac8", "#b37384", "#f5c57a", {
          belly: "#fff7f9",
          face: "#ffffff",
          earInner: "#eebac8",
          nose: "#eeab56",
          glow: "#db9bab",
        }),
      ),
      cw(
        "matcha",
        "抹茶企鹅",
        "Matcha Pip",
        ["#7da384", "#f2f9f2"],
        pal("#7da384", "#9fc2a5", "#5c8063", "#ebc06c", {
          belly: "#f5faf5",
          face: "#ffffff",
          earInner: "#9fc2a5",
          nose: "#e8a84e",
          glow: "#82a889",
        }),
      ),
      cw(
        "cocoa",
        "可可企鹅",
        "Cocoa Pip",
        ["#6e564a", "#faf3eb"],
        pal("#6e564a", "#8d7264", "#4f3c33", "#e8b96a", {
          belly: "#fcf7f1",
          face: "#fffdf9",
          earInner: "#8d7264",
          nose: "#e8a44a",
          glow: "#8e7365",
        }),
      ),
    ],
  },
  {
    id: "seal",
    category: "water",
    name: { "zh-CN": "小海豹", en: "Seal" },
    tagline: { "zh-CN": "白团糯米 · 软萌大眼", en: "Mochi round · Soulful eyes" },
    desc: {
      "zh-CN": "光滑无耳的糯米团子轮廓配圆滚滚胡须垫与水灵大眼，纯粹干净，一眼治愈所有疲惫。",
      en: "A pure earless mochi-teardrop silhouette with cloud-soft whisker pads and big soulful eyes — effortlessly soothing.",
    },
    defaultColorwayId: "snow",
    defaultAccessoryId: "none",
    defaultPersona: {
      "zh-CN": {
        name: "糯米",
        tone: "轻柔、纯粹、开心",
        greeting: "啵～我是糯米！把想做的事告诉我，我圆滚滚地陪你一起搞定。",
        rules: [
          "回复干净轻盈、温和友好，不添多余噪音。",
          "涉及删文件、花钱或对外发消息前一定先确认。",
          "多步骤任务拆成事项稳妥跟进，做好来轻轻喊你。",
          "把重要偏好整洁地记进记忆笔记里。",
        ],
      },
      en: {
        name: "Mochi Seal",
        tone: "Soft, pure, sunny",
        greeting: "Boop! I'm Mochi — pure calm and happy to glide through whatever you're working on.",
        rules: [
          "Keep replies clean, gentle and pleasantly concise.",
          "Always confirm before deleting, spending or messaging others.",
          "Track multi-step jobs cleanly in matters and check back warmly.",
          "Save lasting preferences neatly in topic notes.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["软软弹了一下，像一颗糯米团子～", "水灵大眼弯成月牙啦！", "啵啵～今天也被治愈到了吗？"],
      en: [
        "Squished like a happy little mochi!",
        "Big soulful eyes crinkled with joy!",
        "Smooth, cozy and right here with you.",
      ],
    },
    colorways: [
      cw(
        "snow",
        "雪团白豹",
        "Snow Mochi",
        ["#eef2f6", "#c6d2df"],
        pal("#eef2f6", "#ffffff", "#bfc9d6", "#b8c5d4", {
          belly: "#ffffff",
          face: "#ffffff",
          earInner: "#dde5ee",
          nose: "#4a4e57",
          glow: "#c8d4e2",
        }),
      ),
      cw(
        "harbor",
        "雾蓝斑豹",
        "Harbor Mist",
        ["#9fb3c4", "#edf3f8"],
        pal("#9fb3c4", "#c0d1df", "#798fa1", "#6c8194", {
          belly: "#f3f7fb",
          face: "#f6f9fc",
          earInner: "#c8d7e4",
          nose: "#3e4a56",
          glow: "#9eb3c4",
        }),
      ),
      cw(
        "cream",
        "奶油麻薯",
        "Cream Mochi",
        ["#f2e9da", "#d8c6ac"],
        pal("#f2e9da", "#fffdf8", "#cbb99e", "#c9b599", {
          belly: "#fffdf8",
          face: "#fffdf9",
          earInner: "#e6d8c3",
          nose: "#57483e",
          glow: "#dfd0b9",
        }),
      ),
      cw(
        "peach",
        "樱桃奶豹",
        "Blush Seal",
        ["#f1ced3", "#fff4f6"],
        pal("#f1ced3", "#fce4e8", "#cca0a7", "#d9aab1", {
          belly: "#fff7f8",
          face: "#fff9fa",
          earInner: "#f5d3d8",
          nose: "#68484f",
          glow: "#eebec6",
        }),
      ),
      cw(
        "mint",
        "海盐薄荷",
        "Sea Salt",
        ["#b3d7ce", "#eff9f6"],
        pal("#b3d7ce", "#d2ebe4", "#88b3a8", "#7ea99e", {
          belly: "#f4fbf9",
          face: "#f7fcfb",
          earInner: "#cce6df",
          nose: "#3f5953",
          glow: "#a9d2c8",
        }),
      ),
      cw(
        "slate",
        "深海墨豹",
        "Deep Slate",
        ["#576375", "#dce3ed"],
        pal("#576375", "#768499", "#3c4656", "#8796ad", {
          belly: "#e5ebf2",
          face: "#edf1f7",
          earInner: "#6e7b8f",
          nose: "#282f3b",
          glow: "#7888a1",
        }),
      ),
    ],
  },
  {
    id: "frog",
    category: "water",
    name: { "zh-CN": "小青蛙", en: "Frog" },
    tagline: { "zh-CN": "元气笑脸 · 荷塘乐天派", en: "Sunny smile · Pond optimist" },
    desc: {
      "zh-CN": "经典双拱大眼配软绵宽笑脸与暖粉腮红，天生的乐天派，把每天的好运气带到你桌边。",
      en: "Iconic twin eye domes, rosy cheeks and a wide sunny smile — an upbeat little optimist that brightens every session.",
    },
    defaultColorwayId: "leaf",
    defaultAccessoryId: "none",
    defaultPersona: {
      "zh-CN": {
        name: "呱呱",
        tone: "明朗、乐观、爽快",
        greeting: "呱！我是呱呱～今天有什么好玩的想法？一起轻松拿下！",
        rules: [
          "语气明朗乐观、回复简洁干脆，给足正反馈。",
          "涉及删除、花钱或对外沟通，一定先问过你再动。",
          "多步骤任务拆成事项稳步完成并快乐来报喜。",
          "把你的喜好与习惯按主题记在笔记里。",
        ],
      },
      en: {
        name: "Pip Frog",
        tone: "Sunny, upbeat, crisp",
        greeting: "Ribbit! Ready for a great session — tell me what we're tackling today!",
        rules: [
          "Keep replies sunny, crisp and encouraging.",
          "Always confirm before deleting, spending or messaging others.",
          "Track multi-step jobs in matters and hop back with updates.",
          "Keep preferences neatly saved in topic memory.",
        ],
      },
    },
    patLines: {
      "zh-CN": ["开心得原地弹了一下～", "呱！好运气 +100%！", "大眼睛眨巴眨巴，灵感来啦！"],
      en: ["Gave a joyful little pond hop!", "Sunny luck boosted to 100%!", "Wide smile locked in — let's go!"],
    },
    colorways: [
      cw(
        "leaf",
        "青叶雨蛙",
        "Pond Leaf",
        ["#84bc77", "#e8f5dc"],
        pal("#84bc77", "#a8d69a", "#5f9653", "#6da661", {
          belly: "#eff8e5",
          face: "#eff8e6",
          earInner: "#a8d69a",
          blush: "#f29d96",
          glow: "#88c27b",
        }),
      ),
      cw(
        "matcha",
        "抹茶奶蛙",
        "Matcha Frog",
        ["#9ec08d", "#f1f7e8"],
        pal("#9ec08d", "#bed9af", "#789b68", "#82a671", {
          belly: "#f5faee",
          face: "#f6fbf0",
          earInner: "#bed9af",
          blush: "#f0a29a",
          glow: "#9ec28e",
        }),
      ),
      cw(
        "sky",
        "晴空树蛙",
        "Sky Frog",
        ["#82b7d6", "#eaf5fc"],
        pal("#82b7d6", "#a8d2ea", "#5d91b2", "#699ebe", {
          belly: "#f2f9fd",
          face: "#f3fafe",
          earInner: "#a8d2ea",
          blush: "#f2a2ac",
          glow: "#85bad8",
        }),
      ),
      cw(
        "lemon",
        "柠檬黄蛙",
        "Lemon Frog",
        ["#e6cb6c", "#fdf7dc"],
        pal("#e6cb6c", "#f5e196", "#c0a447", "#cbb052", {
          belly: "#fefae8",
          face: "#fffbeb",
          earInner: "#f5e196",
          blush: "#f29f8f",
          glow: "#e8ce72",
        }),
      ),
      cw(
        "peach",
        "草莓粉蛙",
        "Berry Frog",
        ["#e6a3b0", "#fdeef1"],
        pal("#e6a3b0", "#f6c4ce", "#c07d8b", "#cc8997", {
          belly: "#fff4f6",
          face: "#fff6f8",
          earInner: "#f6c4ce",
          blush: "#ea889c",
          glow: "#e8a6b3",
        }),
      ),
      cw(
        "lotus",
        "荷塘碧蛙",
        "Lotus Teal",
        ["#6fb3a6", "#e6f6f2"],
        pal("#6fb3a6", "#95cfc4", "#4f8f82", "#5a9c8f", {
          belly: "#eef9f6",
          face: "#f0faf7",
          earInner: "#95cfc4",
          blush: "#f2a09a",
          glow: "#73b8ab",
        }),
      ),
    ],
  },
];

const RAW_COMPANION_ACCESSORY_SLOTS: readonly { id: CompanionAccessorySlot; label: BaseLocalizedText }[] = [
  { id: "head", label: { "zh-CN": "头饰", en: "Head" } },
  { id: "ear", label: { "zh-CN": "耳饰", en: "Ear" } },
  { id: "eyes", label: { "zh-CN": "眼颊", en: "Face" } },
  { id: "charm", label: { "zh-CN": "光饰", en: "Charm" } },
];

const RAW_COMPANION_ACCESSORIES: readonly RawCompanionAccessoryDef[] = [
  {
    id: "none",
    name: { "zh-CN": "无配饰", en: "None" },
    desc: { "zh-CN": "保持原本清爽造型", en: "Clean natural look" },
    accent: "#9aa59d",
  },
  // Head slot
  {
    id: "sprout",
    slot: "head",
    name: { "zh-CN": "小嫩芽", en: "Sprout" },
    desc: { "zh-CN": "头顶一株生机嫩叶", en: "A fresh little sprout" },
    accent: "#74b468",
  },
  {
    id: "tangerine",
    slot: "head",
    name: { "zh-CN": "小橘子", en: "Tangerine" },
    desc: { "zh-CN": "顶颗圆圆小橘子，稳住心态", en: "A tiny lucky tangerine" },
    accent: "#ef9442",
  },
  {
    id: "beret",
    slot: "head",
    name: { "zh-CN": "陶艺贝雷帽", en: "Studio Beret" },
    desc: { "zh-CN": "温润奶油画师小帽", en: "Warm sculpted artist beret" },
    accent: "#b5695b",
  },
  {
    id: "headphones",
    slot: "head",
    name: { "zh-CN": "奶油耳机", en: "Headphones" },
    desc: { "zh-CN": "专注写代码的温柔头戴", en: "Cozy focus headphones" },
    accent: "#7399c6",
  },
  {
    id: "crown",
    slot: "head",
    name: { "zh-CN": "暖金小皇冠", en: "Tiny Crown" },
    desc: { "zh-CN": "一顶圆润小巧的素瓷金冠", en: "A dainty glazed gold crown" },
    accent: "#e3b652",
  },
  // Ear slot
  {
    id: "bow",
    slot: "ear",
    name: { "zh-CN": "丝带蝴蝶结", en: "Ribbon Bow" },
    desc: { "zh-CN": "耳畔一朵柔色蝴蝶结", en: "A soft pastel ribbon bow" },
    accent: "#e08aa4",
  },
  {
    id: "flower",
    slot: "ear",
    name: { "zh-CN": "小雏菊", en: "Daisy Clip" },
    desc: { "zh-CN": "耳侧别一朵奶白小雏菊", en: "A tiny ivory daisy by the ear" },
    accent: "#efc259",
  },
  {
    id: "clover",
    slot: "ear",
    name: { "zh-CN": "四叶草", en: "Clover Clip" },
    desc: { "zh-CN": "带来好运的清透小幸运草", en: "A fresh lucky four-leaf clover" },
    accent: "#68ab6c",
  },
  // Eyes & face slot
  {
    id: "glasses",
    slot: "eyes",
    name: { "zh-CN": "圆框眼镜", en: "Round Glasses" },
    desc: { "zh-CN": "温润金丝学者范", en: "Cozy gold-rim glasses" },
    accent: "#c79a52",
  },
  {
    id: "shades",
    slot: "eyes",
    name: { "zh-CN": "暖珀墨镜", en: "Amber Shades" },
    desc: { "zh-CN": "清透琥珀色圆墨镜", en: "Translucent warm amber shades" },
    accent: "#7d6452",
  },
  {
    id: "bandaid",
    slot: "eyes",
    name: { "zh-CN": "元气创可贴", en: "Cheek Plaster" },
    desc: { "zh-CN": "脸颊一贴软萌元气创可贴", en: "A cute pastel cheek bandage" },
    accent: "#e8a58e",
  },
  // Charm slot
  {
    id: "star",
    slot: "charm",
    name: { "zh-CN": "微光星星", en: "Star Charm" },
    desc: { "zh-CN": "一颗漂浮的暖金小星", en: "A tiny floating star" },
    accent: "#ecc25d",
  },
  {
    id: "halo",
    slot: "charm",
    name: { "zh-CN": "温润瓷环", en: "Ceramic Halo" },
    desc: { "zh-CN": "淡淡悬浮的釉光小环", en: "A gentle floating glaze ring" },
    accent: "#d8bc82",
  },
  {
    id: "heart",
    slot: "charm",
    name: { "zh-CN": "暖粉小爱心", en: "Blush Heart" },
    desc: { "zh-CN": "轻轻漂浮的素瓷小桃心", en: "A soft floating blush heart" },
    accent: "#e48fa0",
  },
];

export const COMPANION_SPECIES: readonly CompanionSpeciesDef[] = RAW_COMPANION_SPECIES.map((sp) => ({
  ...sp,
  name: hydrateText(sp.name, (loc) => COMPANION_CATALOG_L10N[loc].species[sp.id]?.name),
  tagline: hydrateText(sp.tagline, (loc) => COMPANION_CATALOG_L10N[loc].species[sp.id]?.tagline),
  desc: hydrateText(sp.desc, (loc) => COMPANION_CATALOG_L10N[loc].species[sp.id]?.desc),
  defaultPersona: hydrateRecord(sp.defaultPersona, (loc) => COMPANION_CATALOG_L10N[loc].species[sp.id]?.defaultPersona),
  patLines: hydrateRecord(sp.patLines, (loc) => COMPANION_CATALOG_L10N[loc].species[sp.id]?.patLines),
  colorways: sp.colorways.map((item) => ({
    ...item,
    name: hydrateText(item.name, (loc) => COMPANION_CATALOG_L10N[loc].species[sp.id]?.colorways[item.id]),
  })),
}));

export const COMPANION_ACCESSORY_SLOTS: readonly { id: CompanionAccessorySlot; label: LocalizedText }[] =
  RAW_COMPANION_ACCESSORY_SLOTS.map((slot) => ({
    id: slot.id,
    label: hydrateText(slot.label, (loc) => COMPANION_CATALOG_L10N[loc].slots[slot.id]),
  }));

export const COMPANION_ACCESSORIES: readonly CompanionAccessoryDef[] = RAW_COMPANION_ACCESSORIES.map((acc) => ({
  ...acc,
  name: hydrateText(acc.name, (loc) => COMPANION_CATALOG_L10N[loc].accessories[acc.id]?.name),
  desc: hydrateText(acc.desc, (loc) => COMPANION_CATALOG_L10N[loc].accessories[acc.id]?.desc),
}));

export const COMPANION_TONE_PRESETS: readonly CompanionTonePreset[] = [
  {
    id: "warm",
    label: {
      "zh-CN": "温和",
      "zh-TW": "溫和",
      en: "Warm",
      ja: "穏やか",
      ko: "따뜻함",
      es: "Cálido",
      fr: "Chaleureux",
      de: "Warm",
      "pt-BR": "Acolhedor",
      ru: "Тёплый",
    },
    tone: {
      "zh-CN": "简短、温和",
      "zh-TW": "簡短、溫和",
      en: "Brief, warm",
      ja: "簡潔で穏やか",
      ko: "간결하고 따뜻함",
      es: "Breve y cercano",
      fr: "Bref et chaleureux",
      de: "Kurz, warmherzig",
      "pt-BR": "Breve e acolhedor",
      ru: "Краткий и дружелюбный",
    },
    rule: {
      "zh-CN": "说话简短、温和，不确定时先问。",
      "zh-TW": "說話簡短、溫和，不確定時先問。",
      en: "Keep replies brief and warm; ask first when uncertain.",
      ja: "簡潔で穏やかに返答し、迷ったら先に確認する。",
      ko: "짧고 따뜻하게 답하며, 불확실할 때는 먼저 물어봅니다.",
      es: "Responde con brevedad y calidez; pregunta primero si hay dudas.",
      fr: "Répondez brièvement et chaleureusement ; demandez en cas de doute.",
      de: "Antworte kurz und freundlich; frag bei Unsicherheit zuerst nach.",
      "pt-BR": "Responda de forma breve e acolhedora; pergunte antes em caso de dúvida.",
      ru: "Отвечай кратко и доброжелательно; при сомнениях сначала спрашивай.",
    },
  },
  {
    id: "lively",
    label: {
      "zh-CN": "活泼",
      "zh-TW": "活潑",
      en: "Lively",
      ja: "陽気",
      ko: "활기참",
      es: "Alegre",
      fr: "Vif",
      de: "Lebhaft",
      "pt-BR": "Animado",
      ru: "Живой",
    },
    tone: {
      "zh-CN": "轻松、元气、爱互动",
      "zh-TW": "輕鬆、元氣、愛互動",
      en: "Upbeat, playful, lively",
      ja: "明るく軽快で親しみやすい",
      ko: "경쾌하고 유쾌함",
      es: "Animado, juguetón y cercano",
      fr: "Enjoué, léger et dynamique",
      de: "Locker, verspielt, lebhaft",
      "pt-BR": "Leve, divertido e animado",
      ru: "Бодрый, лёгкий и игривый",
    },
    rule: {
      "zh-CN": "说话轻松元气，带一点恰到好处的活泼感。",
      "zh-TW": "說話輕鬆元氣，帶一點恰到好處的活潑感。",
      en: "Keep replies upbeat and lively without getting noisy.",
      ja: "うるさくなりすぎず、明るく軽快に返答する。",
      ko: "지나치지 않게 경쾌하고 활기차게 답합니다.",
      es: "Mantén un tono alegre y ágil sin resultar excesivo.",
      fr: "Gardez un ton enjoué et dynamique sans en faire trop.",
      de: "Bleib locker und lebhaft, ohne aufdringlich zu wirken.",
      "pt-BR": "Mantenha respostas leves e animadas sem exagerar.",
      ru: "Отвечай бодро и живо, но без лишнего шума.",
    },
  },
  {
    id: "pro",
    label: {
      "zh-CN": "专业",
      "zh-TW": "專業",
      en: "Crisp",
      ja: "簡潔",
      ko: "전문적",
      es: "Directo",
      fr: "Précis",
      de: "Präzise",
      "pt-BR": "Direto",
      ru: "Чёткий",
    },
    tone: {
      "zh-CN": "简洁、专业、重结论",
      "zh-TW": "簡潔、專業、重結論",
      en: "Concise, structured, clear",
      ja: "簡潔・明確・結論重視",
      ko: "간결하고 체계적임",
      es: "Conciso, estructurado y claro",
      fr: "Concis, structuré et clair",
      de: "Kompakt, strukturiert, klar",
      "pt-BR": "Conciso, estruturado e claro",
      ru: "Лаконичный, структурированный, точный",
    },
    rule: {
      "zh-CN": "先给结论与下一步，表述克制精准。",
      "zh-TW": "先給結論與下一步，表述克制精準。",
      en: "Lead with conclusions and clear next steps.",
      ja: "結論と次のアクションを先に明確に伝える。",
      ko: "결론과 다음 단계를 먼저 명확하게 제시합니다.",
      es: "Empieza con las conclusiones y los siguientes pasos claros.",
      fr: "Commencez par les conclusions et les prochaines étapes claires.",
      de: "Beginne mit Ergebnissen und klaren nächsten Schritten.",
      "pt-BR": "Comece pelas conclusões e próximos passos claros.",
      ru: "Начинай с выводов и понятных следующих шагов.",
    },
  },
  {
    id: "zen",
    label: {
      "zh-CN": "松弛",
      "zh-TW": "從容",
      en: "Zen",
      ja: "落ち着き",
      ko: "차분함",
      es: "Sereno",
      fr: "Serein",
      de: "Ruhig",
      "pt-BR": "Sereno",
      ru: "Спокойный",
    },
    tone: {
      "zh-CN": "松弛、沉稳、不催促",
      "zh-TW": "從容、沉穩、不催促",
      en: "Calm, grounded, unhurried",
      ja: "穏やかで落ち着き、焦らせない",
      ko: "차분하고 여유로움",
      es: "Tranquilo, sereno y sin prisas",
      fr: "Calme, posé et sans hâte",
      de: "Ruhig, geerdet, unaufgeregt",
      "pt-BR": "Calmo, centrado e sem pressa",
      ru: "Спокойный, вдумчивый, без спешки",
    },
    rule: {
      "zh-CN": "保持沉稳松弛的节奏，帮用户从容推进。",
      "zh-TW": "保持沉穩從容的節奏，協助使用者穩步推進。",
      en: "Keep a calm, grounded rhythm that lowers stress.",
      ja: "落ち着いたペースを保ち、安心して進められるよう支える。",
      ko: "차분하고 안정적인 호흡으로 부담을 덜어 줍니다.",
      es: "Mantén un ritmo sereno y tranquilo que reduzca el estrés.",
      fr: "Gardez un rythme calme et posé qui apaise la charge mentale.",
      de: "Bewahre einen ruhigen, geerdeten Rhythmus ohne Hektik.",
      "pt-BR": "Mantenha um ritmo calmo e centrado que reduza o estresse.",
      ru: "Держи спокойный, ровный ритм, снижающий напряжение.",
    },
  },
];

export const COMPANION_DOMAINS: readonly CompanionDomainDef[] = [
  {
    id: "workspaces",
    title: {
      "zh-CN": "项目与工作区",
      "zh-TW": "專案與工作區",
      en: "Projects & Workspaces",
      ja: "プロジェクトとワークスペース",
      ko: "프로젝트 및 워크스페이스",
      es: "Proyectos y espacios de trabajo",
      fr: "Projets et espaces de travail",
      de: "Projekte & Arbeitsbereiche",
      "pt-BR": "Projetos e espaços de trabalho",
      ru: "Проекты и рабочие области",
    },
    sub: {
      "zh-CN": "创建、登记、归档、重命名",
      "zh-TW": "建立、註冊、封存、重新命名",
      en: "Create, register, archive, rename",
      ja: "作成・登録・アーカイブ・名前変更",
      ko: "생성, 등록, 보관, 이름 변경",
      es: "Crear, registrar, archivar, renombrar",
      fr: "Créer, enregistrer, archiver, renommer",
      de: "Erstellen, registrieren, archivieren, umbenennen",
      "pt-BR": "Criar, registrar, arquivar, renomear",
      ru: "Создание, регистрация, архивирование, переименование",
    },
  },
  {
    id: "agents",
    title: {
      "zh-CN": "其他 Agent",
      "zh-TW": "其他 Agent",
      en: "Other Agents",
      ja: "他の Agent",
      ko: "다른 Agent",
      es: "Otros Agentes",
      fr: "Autres Agents",
      de: "Andere Agents",
      "pt-BR": "Outros Agentes",
      ru: "Другие Агенты",
    },
    sub: {
      "zh-CN": "发消息、重试、归档",
      "zh-TW": "傳送訊息、重試、封存",
      en: "Message, retry, archive",
      ja: "メッセージ送信・再試行・アーカイブ",
      ko: "메시지 전송, 재시도, 보관",
      es: "Enviar mensajes, reintentar, archivar",
      fr: "Envoyer un message, réessayer, archiver",
      de: "Nachrichten senden, wiederholen, archivieren",
      "pt-BR": "Enviar mensagens, tentar novamente, arquivar",
      ru: "Сообщения, повтор, архивирование",
    },
  },
  {
    id: "automations",
    title: {
      "zh-CN": "计划与自动化",
      "zh-TW": "排程與自動化",
      en: "Schedules & Automations",
      ja: "プランと自動化",
      ko: "일정 및 자동화",
      es: "Planes y automatizaciones",
      fr: "Plans et automatisations",
      de: "Pläne & Automatisierungen",
      "pt-BR": "Planos e automações",
      ru: "Планы и автоматизация",
    },
    sub: {
      "zh-CN": "启用、暂停、修改；偶发失败时重试",
      "zh-TW": "啟用、暫停、修改；偶發失敗時重試",
      en: "Enable, pause, update, retry",
      ja: "有効化・一時停止・更新・再試行",
      ko: "활성화, 일시 중지, 수정, 재시도",
      es: "Activar, pausar, actualizar, reintentar",
      fr: "Activer, suspendre, modifier, réessayer",
      de: "Aktivieren, pausieren, anpassen, wiederholen",
      "pt-BR": "Ativar, pausar, atualizar, tentar novamente",
      ru: "Включение, пауза, изменение, повтор",
    },
  },
  {
    id: "extensions",
    title: {
      "zh-CN": "Library、插件与 MCP",
      "zh-TW": "Library、外掛與 MCP",
      en: "Library, Plugins & MCP",
      ja: "ライブラリ・プラグイン・MCP",
      ko: "라이브러리, 플러그인 및 MCP",
      es: "Biblioteca, complementos y MCP",
      fr: "Bibliothèque, extensions et MCP",
      de: "Bibliothek, Plugins & MCP",
      "pt-BR": "Biblioteca, plugins e MCP",
      ru: "Библиотека, плагины и MCP",
    },
    sub: {
      "zh-CN": "重连、启用或停用",
      "zh-TW": "重新連線、啟用或停用",
      en: "Reconnect, enable or disable",
      ja: "再接続・有効化・無効化",
      ko: "재연결, 활성화 또는 비활성화",
      es: "Reconectar, activar o desactivar",
      fr: "Reconnecter, activer ou désactiver",
      de: "Neu verbinden, aktivieren oder deaktivieren",
      "pt-BR": "Reconectar, ativar ou desativar",
      ru: "Переподключение, включение и отключение",
    },
  },
  {
    id: "models",
    title: {
      "zh-CN": "模型与账号",
      "zh-TW": "模型與帳號",
      en: "Models & Accounts",
      ja: "モデルとアカウント",
      ko: "모델 및 계정",
      es: "Modelos y cuentas",
      fr: "Modèles et comptes",
      de: "Modelle & Konten",
      "pt-BR": "Modelos e contas",
      ru: "Модели и учётные записи",
    },
    sub: {
      "zh-CN": "切换默认模型",
      "zh-TW": "切換預設模型",
      en: "Switch default model",
      ja: "デフォルトモデルの切り替え",
      ko: "기본 모델 전환",
      es: "Cambiar modelo predeterminado",
      fr: "Changer de modèle par défaut",
      de: "Standardmodell wechseln",
      "pt-BR": "Alternar modelo padrão",
      ru: "Смена модели по умолчанию",
    },
  },
  {
    id: "host",
    title: {
      "zh-CN": "本机 Host 服务",
      "zh-TW": "本機 Host 服務",
      en: "Local Host Service",
      ja: "ローカル Host サービス",
      ko: "로컬 Host 서비스",
      es: "Servicio Host local",
      fr: "Service Host local",
      de: "Lokaler Host-Dienst",
      "pt-BR": "Serviço Host local",
      ru: "Локальная служба Host",
    },
    sub: {
      "zh-CN": "安排更新、清理已完成资源",
      "zh-TW": "排程更新、清理已完成資源",
      en: "Schedule updates, tidy finished resources",
      ja: "更新の予約、完了済みリソースの整理",
      ko: "업데이트 예약, 완료된 리소스 정리",
      es: "Programar actualizaciones y limpiar recursos",
      fr: "Planifier les mises à jour et nettoyer les ressources",
      de: "Updates planen, abgeschlossene Ressourcen aufräumen",
      "pt-BR": "Agendar atualizações e limpar recursos concluídos",
      ru: "Планирование обновлений и очистка ресурсов",
    },
  },
  {
    id: "connections",
    title: {
      "zh-CN": "远程 Host 连接",
      "zh-TW": "遠端 Host 連線",
      en: "Remote Host Connections",
      ja: "リモート Host 接続",
      ko: "원격 Host 연결",
      es: "Conexiones a Hosts remotos",
      fr: "Connexions aux Hosts distants",
      de: "Remote-Host-Verbindungen",
      "pt-BR": "Conexões a Hosts remotos",
      ru: "Подключения к удалённым Host",
    },
    sub: {
      "zh-CN": "断开后重连",
      "zh-TW": "斷線後重新連線",
      en: "Reconnect after disconnect",
      ja: "切断後の再接続",
      ko: "연결 끊김 후 재연결",
      es: "Reconectar tras una desconexión",
      fr: "Reconnecter après une coupure",
      de: "Nach Verbindungsabbruch neu verbinden",
      "pt-BR": "Reconectar após desconexão",
      ru: "Переподключение после разрыва",
    },
  },
  {
    id: "storage",
    title: {
      "zh-CN": "存储与缓存",
      "zh-TW": "儲存空間與快取",
      en: "Storage & Caches",
      ja: "ストレージとキャッシュ",
      ko: "저장 공간 및 캐시",
      es: "Almacenamiento y cachés",
      fr: "Stockage et caches",
      de: "Speicher & Caches",
      "pt-BR": "Armazenamento e caches",
      ru: "Хранилище и кеш",
    },
    sub: {
      "zh-CN": "清理可重新生成的缓存",
      "zh-TW": "清理可重新產生的快取",
      en: "Clean regenerable build caches",
      ja: "再生成可能なキャッシュを削除",
      ko: "다시 생성 가능한 캐시 정리",
      es: "Limpiar cachés regenerables",
      fr: "Nettoyer les caches régénérables",
      de: "Wiederherstellbare Caches leeren",
      "pt-BR": "Limpar caches regeneráveis",
      ru: "Очистка восстанавливаемого кеша",
    },
  },
];

export function getCompanionSpecies(id: string): CompanionSpeciesDef {
  return COMPANION_SPECIES.find((s) => s.id === id) ?? (COMPANION_SPECIES[0] as CompanionSpeciesDef);
}

export function getCompanionColorway(speciesId: string, colorwayId: string): CompanionColorway {
  const species = getCompanionSpecies(speciesId);
  return species.colorways.find((c) => c.id === colorwayId) ?? (species.colorways[0] as CompanionColorway);
}

export function getCompanionAccessory(id: string): CompanionAccessoryDef {
  return COMPANION_ACCESSORIES.find((a) => a.id === id) ?? (COMPANION_ACCESSORIES[0] as CompanionAccessoryDef);
}

/** Resolves ordered multi-slot accessories (up to 1 per slot), falling back cleanly to legacy `accessoryId`. */
export function resolveCompanionAccessories(
  appearance: Pick<CompanionAppearance, "accessoryId" | "accessoryIds">,
): CompanionAccessoryId[] {
  const raw =
    appearance.accessoryIds !== undefined
      ? appearance.accessoryIds
      : appearance.accessoryId && appearance.accessoryId !== "none"
        ? [appearance.accessoryId]
        : [];
  const bySlot = new Map<CompanionAccessorySlot, CompanionAccessoryId>();
  for (const id of raw) {
    const def = COMPANION_ACCESSORIES.find((a) => a.id === id);
    if (!def || def.id === "none" || !def.slot) continue;
    bySlot.set(def.slot, def.id);
  }
  const slotOrder: readonly CompanionAccessorySlot[] = ["ear", "eyes", "head", "charm"];
  const out: CompanionAccessoryId[] = [];
  for (const slot of slotOrder) {
    const id = bySlot.get(slot);
    if (id) out.push(id);
  }
  return out;
}

/** Toggles one accessory inside a multi-slot loadout (picking `"none"` clears all; same-slot swaps cleanly). */
export function toggleCompanionAccessory(
  current: readonly string[],
  nextId: CompanionAccessoryId,
): CompanionAccessoryId[] {
  if (nextId === "none") return [];
  const target = getCompanionAccessory(nextId);
  if (!target.slot || target.id === "none") return [];
  const resolved = resolveCompanionAccessories({ accessoryId: "none", accessoryIds: [...current] });
  if (resolved.includes(target.id)) {
    return resolved.filter((id) => id !== target.id);
  }
  const filtered = resolved.filter((id) => getCompanionAccessory(id).slot !== target.slot);
  return resolveCompanionAccessories({ accessoryId: "none", accessoryIds: [...filtered, target.id] });
}

function parseHex(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  const raw = m?.[1];
  if (!raw) return null;
  const n = parseInt(raw, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function toHex(r: number, g: number, b: number): string {
  const c = (v: number) =>
    Math.max(0, Math.min(255, Math.round(v)))
      .toString(16)
      .padStart(2, "0");
  return `#${c(r)}${c(g)}${c(b)}`;
}

function mixHex(a: string, b: string, weightB: number): string {
  const pa = parseHex(a);
  const pb = parseHex(b);
  if (!pa || !pb) return a;
  const w = Math.max(0, Math.min(1, weightB));
  return toHex(pa[0] * (1 - w) + pb[0] * w, pa[1] * (1 - w) + pb[1] * w, pa[2] * (1 - w) + pb[2] * w);
}

/** Derives harmonious highlight, shade, accent and glow tones from any user-picked #rrggbb coat color. */
export function deriveCustomPalette(base: CompanionColorPalette, customHex: string): CompanionColorPalette {
  const rgb = parseHex(customHex);
  if (!rgb) return base;
  const luma = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
  const coatLight = mixHex(customHex, "#ffffff", luma > 0.72 ? 0.35 : 0.28);
  const coatDark = mixHex(customHex, "#221e1c", luma < 0.28 ? 0.34 : 0.24);
  const accent = luma < 0.36 ? mixHex(customHex, "#f7e3b5", 0.55) : mixHex(customHex, "#fff7e8", 0.42);
  const glow = luma < 0.3 ? mixHex(customHex, "#c5d2e8", 0.35) : customHex;
  return {
    ...base,
    coat: customHex,
    coatLight,
    coatDark,
    accent,
    glow,
  };
}

export function resolveCompanionPalette(
  appearance: Pick<
    CompanionAppearance,
    "speciesId" | "colorwayId" | "customCoatColor" | "customAccentColor" | "customEyeColor" | "customAvatar"
  >,
): CompanionColorPalette {
  const colorway = getCompanionColorway(appearance.speciesId, appearance.colorwayId);
  let palette = appearance.customCoatColor
    ? deriveCustomPalette(colorway.palette, appearance.customCoatColor)
    : colorway.palette;
  if (appearance.customAccentColor && parseHex(appearance.customAccentColor)) {
    palette = { ...palette, accent: appearance.customAccentColor };
  }
  if (appearance.customEyeColor && parseHex(appearance.customEyeColor)) {
    palette = { ...palette, eye: appearance.customEyeColor };
  }
  if (appearance.customAvatar?.dominantGlow && parseHex(appearance.customAvatar.dominantGlow)) {
    palette = { ...palette, glow: appearance.customAvatar.dominantGlow };
  }
  return palette;
}

export function defaultPersonaForSpecies(speciesId: string, locale: CompanionLocale = "zh-CN"): CompanionPersona {
  const species = getCompanionSpecies(speciesId);
  const p = species.defaultPersona[locale];
  return {
    name: p.name,
    tone: p.tone,
    greeting: p.greeting,
    rules: [...p.rules],
  };
}

const COMBO_PAT_LINES: Record<CompanionLocale, readonly string[]> = hydrateRecord(
  {
    "zh-CN": ["唔…有点不好意思了～", "手感这么好吗，开心得耳朵都在晃啦。", "收到满满能量，今天稳稳在线！"],
    en: [
      "Hehe, getting a little rosy here…",
      "That really made my day — ears wiggling with joy.",
      "Full of calm warmth now — ready for anything!",
    ],
  },
  (loc) => COMPANION_CATALOG_L10N[loc].comboPatLines,
);

const HOLD_PAT_LINES: Record<CompanionLocale, readonly string[]> = hydrateRecord(
  {
    "zh-CN": ["软软靠着你，真舒服…", "安心小憩一秒钟～", "温温热热的，很放松。"],
    en: ["Cozy and grounded…", "Soaking in a calm little moment…", "Warm, unhurried, right here."],
  },
  (loc) => COMPANION_CATALOG_L10N[loc].holdPatLines,
);

export function pickPatLine(
  speciesId: string,
  locale: CompanionLocale,
  seed: number,
  opts?: { combo?: number; kind?: "tap" | "hold"; customLines?: readonly string[] | undefined },
): string {
  if (opts?.customLines && opts.customLines.length > 0) {
    return opts.customLines[Math.abs(seed) % opts.customLines.length] ?? opts.customLines[0] ?? "";
  }
  if (opts?.kind === "hold") {
    const lines = HOLD_PAT_LINES[locale];
    return lines[Math.abs(seed) % lines.length] ?? lines[0] ?? "";
  }
  if ((opts?.combo ?? 1) >= 3) {
    const lines = COMBO_PAT_LINES[locale];
    return lines[Math.abs(seed) % lines.length] ?? lines[0] ?? "";
  }
  const lines = getCompanionSpecies(speciesId).patLines[locale];
  return lines[Math.abs(seed) % lines.length] ?? lines[0] ?? "";
}

export const COMPANION_SPECIES_IDS: readonly CompanionSpeciesId[] = COMPANION_SPECIES.map((s) => s.id);

export function isCompanionSpeciesId(id: string): id is CompanionSpeciesId {
  return COMPANION_SPECIES.some((s) => s.id === id);
}

export function getCompanionTemplateIconMeta(speciesId: string): {
  iconKind: "companion_avatar";
  iconRef: CompanionSpeciesId;
  accent: string;
} {
  const species = getCompanionSpecies(speciesId);
  const colorway = getCompanionColorway(species.id, species.defaultColorwayId);
  return {
    iconKind: "companion_avatar",
    iconRef: species.id,
    accent: colorway.palette.coat,
  };
}

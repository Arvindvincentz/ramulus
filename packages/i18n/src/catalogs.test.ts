import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { IntlMessageFormat } from "intl-messageformat";
import { describe, expect, it } from "vitest";
import {
  allCatalogs as catalogs,
  compareLocale,
  createI18n,
  createLazyI18n,
  DEFAULT_LOCALE,
  formatCountdown,
  formatDate,
  formatDateTime,
  formatList,
  formatNumber,
  formatRelativeShort,
  formatTime,
  getLocaleMeta,
  isCjkLocale,
  joinLocalizedClauses,
  LANGUAGE_SEARCH_KEYWORDS,
  LOCALE_META,
  LOCALE_META_LIST,
  LOCALES,
  type Locale,
  negotiateAcceptLanguage,
  negotiateLocale,
  normalizeLanguageTag,
  parseLocalePreferenceInput,
  resolveLocalePreference,
  resolveSavedLocale,
  translate,
  translateLoaded,
} from "./all.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const HAN_RE = /[\u4e00-\u9fff]/;

/** Keys in non-CJK catalogs that intentionally include CJK autonyms or multilingual search aliases. */
const ALLOWED_NON_CJK_HAN_KEYS = new Set<string>([
  "voice.lang.zh",
  "voice.lang.ja",
  "voice.ttsSample",
  "locale.zhCN",
  "locale.zhTW",
  "locale.ja",
  "locale.zhCNShort",
  "locale.toggleShort",
  "locale.switchPair",
  "palette.switchLanguageSearch",
]);

const NON_CJK_LOCALES: readonly Locale[] = ["en", "es", "fr", "de", "pt-BR", "ru"];
const EUROPEAN_PLURAL_LOCALES: readonly Locale[] = ["en", "es", "fr", "de", "pt-BR"];

type AstElement = ReturnType<IntlMessageFormat["getAst"]>[number];

function collectIcuVars(elements: readonly AstElement[], out = new Set<string>()): Set<string> {
  for (const el of elements) {
    if ("value" in el && typeof el.value === "string" && el.type !== 0) {
      out.add(el.value);
    }
    if ("options" in el && el.options && typeof el.options === "object") {
      for (const opt of Object.values(el.options)) {
        if (opt && typeof opt === "object" && "value" in opt && Array.isArray(opt.value)) {
          collectIcuVars(opt.value as AstElement[], out);
        }
      }
    }
    if ("children" in el && Array.isArray(el.children)) {
      collectIcuVars(el.children as AstElement[], out);
    }
  }
  return out;
}

function collectPluralElements(
  elements: readonly AstElement[],
  out: Array<{ variable: string; forms: Set<string> }> = [],
): Array<{ variable: string; forms: Set<string> }> {
  for (const el of elements) {
    // IntlMessageFormat AST type 6 === plural
    if (el.type === 6 && "value" in el && typeof el.value === "string" && "options" in el && el.options) {
      out.push({ variable: el.value, forms: new Set(Object.keys(el.options)) });
    }
    if ("options" in el && el.options && typeof el.options === "object") {
      for (const opt of Object.values(el.options)) {
        if (opt && typeof opt === "object" && "value" in opt && Array.isArray(opt.value)) {
          collectPluralElements(opt.value as AstElement[], out);
        }
      }
    }
    if ("children" in el && Array.isArray(el.children)) {
      collectPluralElements(el.children as AstElement[], out);
    }
  }
  return out;
}

describe("catalogs (10 mainstream global locales)", () => {
  it("exposes all 10 mainstream locales with English default and complete LOCALE_META", () => {
    expect(LOCALES).toEqual(["zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt-BR", "ru"]);
    expect(DEFAULT_LOCALE).toBe("en");
    expect(LOCALE_META_LIST.length).toBe(LOCALES.length);
    for (const locale of LOCALES) {
      const meta = getLocaleMeta(locale);
      expect(meta).toBe(LOCALE_META[locale]);
      expect(meta.code).toBe(locale);
      expect(meta.autonym.length).toBeGreaterThan(0);
      expect(meta.englishName.length).toBeGreaterThan(0);
      expect(meta.shortLabel.length).toBeGreaterThan(0);
      expect(meta.dir).toBe("ltr");
      expect(meta.searchAliases.length).toBeGreaterThan(0);
      expect(meta.fallbackChain.at(-1)).toBe("en");
    }
    expect(LOCALE_META["zh-TW"].fallbackChain).toEqual(["zh-TW", "zh-CN", "en"]);
    expect(isCjkLocale("zh-CN")).toBe(true);
    expect(isCjkLocale("zh-TW")).toBe(true);
    expect(isCjkLocale("ja")).toBe(true);
    expect(isCjkLocale("ko")).toBe(true);
    expect(isCjkLocale("en")).toBe(false);
    expect(isCjkLocale("ru")).toBe(false);
    expect(LANGUAGE_SEARCH_KEYWORDS).toContain("日本語");
    expect(LANGUAGE_SEARCH_KEYWORDS).toContain("Deutsch");
    expect(LANGUAGE_SEARCH_KEYWORDS).toContain("Русский");
  });

  it("all 10 catalogs have identical key sets and non-empty strings", () => {
    const enKeys = Object.keys(catalogs.en).sort();
    expect(enKeys.length).toBeGreaterThan(9000);
    for (const locale of LOCALES) {
      const keys = Object.keys(catalogs[locale]).sort();
      expect(keys, `${locale} key parity vs en`).toEqual(enKeys);
      const empties: string[] = [];
      for (const [key, value] of Object.entries(catalogs[locale])) {
        if (typeof value !== "string" || value.trim().length === 0) {
          empties.push(key);
        }
      }
      expect(empties, `${locale} empty values`).toEqual([]);
    }
  });

  it("none of the 10 catalog source files declare duplicate object keys", () => {
    for (const locale of LOCALES) {
      const rel = `catalogs/${locale}.ts`;
      const lines = readFileSync(join(HERE, rel), "utf8").split("\n");
      const seen = new Map<string, number>();
      const dups: string[] = [];
      lines.forEach((line, idx) => {
        const match = line.match(/^\s*"([^"]+)":/);
        if (!match?.[1]) return;
        const key = match[1];
        const prev = seen.get(key);
        if (prev !== undefined) dups.push(`${rel}:${idx + 1} duplicates "${key}" (first at line ${prev})`);
        else seen.set(key, idx + 1);
      });
      expect(dups, rel).toEqual([]);
    }
  });

  it("every message across all 10 locales is valid ICU with identical placeholder variables and proper plural forms", () => {
    const enVarMap = new Map<string, string[]>();
    const enPluralKeys = new Set<string>();
    for (const [key, msg] of Object.entries(catalogs.en)) {
      let fmt: IntlMessageFormat | null = null;
      expect(() => {
        fmt = new IntlMessageFormat(msg, "en");
      }, `en ${key}`).not.toThrow();
      if (fmt) {
        const ast = (fmt as IntlMessageFormat).getAst();
        enVarMap.set(key, [...collectIcuVars(ast)].sort());
        if (collectPluralElements(ast).length > 0) enPluralKeys.add(key);
      }
    }
    expect(enPluralKeys.size).toBeGreaterThan(50);

    const varMismatches: string[] = [];
    const pluralIssues: string[] = [];

    for (const locale of LOCALES) {
      if (locale === "en") continue;
      for (const [key, msg] of Object.entries(catalogs[locale])) {
        let fmt: IntlMessageFormat | null = null;
        expect(() => {
          fmt = new IntlMessageFormat(msg, locale);
        }, `${locale} ${key}`).not.toThrow();
        if (!fmt) continue;
        const ast = (fmt as IntlMessageFormat).getAst();
        const vars = [...collectIcuVars(ast)].sort();
        const expected = enVarMap.get(key) ?? [];
        if (vars.join(",") !== expected.join(",")) {
          varMismatches.push(`${locale} ${key}: [${vars.join(", ")}] vs en=[${expected.join(", ")}]`);
        }
        if (enPluralKeys.has(key)) {
          const plurals = collectPluralElements(ast);
          if (locale === "ru") {
            if (plurals.length === 0) {
              pluralIssues.push(`ru ${key}: missing Slavic plural block`);
            } else {
              for (const p of plurals) {
                for (const req of ["one", "few", "many", "other"]) {
                  if (!p.forms.has(req)) {
                    pluralIssues.push(`ru ${key} (${p.variable}): missing "${req}" plural form`);
                  }
                }
              }
            }
          } else if (EUROPEAN_PLURAL_LOCALES.includes(locale)) {
            if (plurals.length === 0) {
              pluralIssues.push(`${locale} ${key}: missing plural block`);
            } else {
              for (const p of plurals) {
                if (!p.forms.has("one") || !p.forms.has("other")) {
                  pluralIssues.push(`${locale} ${key} (${p.variable}): missing "one"/"other" plural forms`);
                }
              }
            }
          }
        }
      }
    }

    expect(varMismatches).toEqual([]);
    expect(pluralIssues).toEqual([]);
  }, 30_000);

  it("contains zero unexpected Han characters in non-CJK catalogs", () => {
    const leaks: string[] = [];
    for (const locale of NON_CJK_LOCALES) {
      for (const [key, msg] of Object.entries(catalogs[locale])) {
        if (ALLOWED_NON_CJK_HAN_KEYS.has(key)) continue;
        if (HAN_RE.test(msg)) leaks.push(`${locale} ${key}: ${msg}`);
      }
    }
    expect(leaks).toEqual([]);
  });

  it("localizes the Companion name consistently across destinations, entry points and the preview", () => {
    const names: Record<Locale, string> = {
      en: "Companion",
      "zh-CN": "伙伴",
      "zh-TW": "夥伴",
      ja: "相棒",
      ko: "동반자",
      es: "Compañero",
      fr: "Compagnon",
      de: "Begleiter",
      "pt-BR": "Parceiro",
      ru: "Компаньон",
    };
    for (const locale of LOCALES) {
      const catalog = catalogs[locale];
      for (const key of [
        "rail.companion",
        "shell.companionMode",
        "mobile.tab.companion",
        "plans.filter.companion",
      ] as const) {
        expect(catalog[key], `${locale} ${key}`).toBe(names[locale]);
      }
      expect(catalog["companion.preview.title"].toLocaleLowerCase(locale)).toContain(
        names[locale].toLocaleLowerCase(locale),
      );
      if (locale === "en") continue;
      const untranslated = Object.entries(catalog)
        .filter(([key, value]) => /\bCompanions?\b/.test(value) && /companion/i.test(key))
        .map(([key]) => key);
      expect(untranslated, locale).toEqual([]);
      for (const key of [
        "companion.panel.capabilitiesSummarySub",
        "companion.market.connectorSub",
        "companion.market.filter.recommended",
        "companion.market.defaultDescription.skill",
      ] as const) {
        expect(catalog[key], `${locale} ${key}`).not.toBe(catalogs.en[key]);
      }
    }
  });

  it("enforces canonical product glossary hygiene in zh-CN", () => {
    const forbidden: Array<{ term: string; allow?: Set<string> }> = [
      { term: "宿主机" },
      { term: "子代理" },
      { term: "能力库" },
      { term: "其它" },
      { term: "宠物", allow: new Set(["companion.tour.personaExample", "companion.onboard.personaPlaceholder"]) },
    ];
    const violations: string[] = [];
    for (const [key, msg] of Object.entries(catalogs["zh-CN"])) {
      for (const rule of forbidden) {
        if (rule.allow?.has(key)) continue;
        if (msg.includes(rule.term)) {
          violations.push(`zh-CN ${key} contains deprecated term "${rule.term}": ${msg}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("formats ICU plurals and selects across English, Chinese, Japanese, Russian, and German", () => {
    const zh = createI18n("zh-CN");
    const en = createI18n("en");
    const ja = createI18n("ja");
    const ru = createI18n("ru");
    const de = createI18n("de");

    expect(translate(zh, "shell.groups", { n: 2 })).toBe("2 个窗组");
    expect(translate(en, "shell.groups", { n: 1 })).toBe("1 group");
    expect(translate(en, "shell.groups", { n: 2 })).toBe("2 groups");
    expect(translate(en, "tool.n.read", { n: 1 })).toBe("Read 1 file");
    expect(translate(en, "tool.n.read", { n: 3 })).toBe("Read 3 files");
    expect(translate(zh, "shell.groupN", { n: 2, current: "yes" })).toBe("窗组 2 · 当前");

    expect(translate(ja, "tool.n.read", { n: 3 })).toContain("3");
    expect(translate(de, "tool.n.read", { n: 1 })).not.toBe(translate(de, "tool.n.read", { n: 3 }));
    // Russian Slavic plural triad: 1 (one) vs 2 (few) vs 5 (many)
    const ru1 = translate(ru, "tool.n.read", { n: 1 });
    const ru2 = translate(ru, "tool.n.read", { n: 2 });
    const ru5 = translate(ru, "tool.n.read", { n: 5 });
    expect(ru1).not.toBe(ru2);
    expect(ru2).not.toBe(ru5);
  });

  it("resolves fallback chains cleanly (zh-TW -> zh-CN -> en) in lazy runtime", () => {
    const inst = createLazyI18n("zh-TW");
    expect(translateLoaded("zh-TW", "rail.workbench")).toBe(catalogs["zh-TW"]["rail.workbench"]);
    expect(translate(inst, "rail.workbench")).toBe(catalogs["zh-TW"]["rail.workbench"]);
  });

  it("negotiates all 10 locales, script variants, Accept-Language headers, URL inputs, and saved preferences", () => {
    expect(normalizeLanguageTag("zh_CN.UTF-8")).toBe("zh-cn");
    expect(normalizeLanguageTag("en_US@euro")).toBe("en-us");
    expect(normalizeLanguageTag("C")).toBe("");
    expect(normalizeLanguageTag("POSIX")).toBe("");

    // Default fallback is now "en" for unsupported locales
    expect(negotiateLocale(["it-IT"])).toBe("en");
    expect(negotiateLocale(["pl-PL"], "zh-CN")).toBe("zh-CN");
    expect(negotiateLocale(["en-US", "zh-CN"])).toBe("en");

    // Script & region disambiguation for Chinese
    expect(negotiateLocale(["zh-TW"])).toBe("zh-TW");
    expect(negotiateLocale(["zh-HK"])).toBe("zh-TW");
    expect(negotiateLocale(["zh-MO"])).toBe("zh-TW");
    expect(negotiateLocale(["zh-Hant"])).toBe("zh-TW");
    expect(negotiateLocale(["zh-Hant-TW"])).toBe("zh-TW");
    expect(negotiateLocale(["zh-CN"])).toBe("zh-CN");
    expect(negotiateLocale(["zh-SG"])).toBe("zh-CN");
    expect(negotiateLocale(["zh-Hans"])).toBe("zh-CN");
    expect(negotiateLocale(["zh"])).toBe("zh-CN");

    // Mainstream global locales
    expect(negotiateLocale(["ja-JP"])).toBe("ja");
    expect(negotiateLocale(["ko-KR"])).toBe("ko");
    expect(negotiateLocale(["es-MX"])).toBe("es");
    expect(negotiateLocale(["fr-CA"])).toBe("fr");
    expect(negotiateLocale(["de-AT"])).toBe("de");
    expect(negotiateLocale(["pt-BR"])).toBe("pt-BR");
    expect(negotiateLocale(["pt-PT"])).toBe("pt-BR");
    expect(negotiateLocale(["pt"])).toBe("pt-BR");
    expect(negotiateLocale(["ru-RU"])).toBe("ru");

    // Accept-Language header negotiation
    expect(negotiateAcceptLanguage("fr-FR;q=0.9, en-US;q=0.8, zh-CN;q=0.5")).toBe("fr");
    expect(negotiateAcceptLanguage("it-IT;q=0.9, de-DE;q=0.7, en-US;q=0.5")).toBe("de");
    expect(negotiateAcceptLanguage("en;q=0.4, zh-Hant-HK;q=0.9")).toBe("zh-TW");
    expect(negotiateAcceptLanguage("en;q=0.4, zh-Hans-CN;q=0.9")).toBe("zh-CN");
    expect(negotiateAcceptLanguage("", "en")).toBe("en");
    expect(negotiateAcceptLanguage("")).toBe("en");

    // URL / CLI / user input parsing
    expect(parseLocalePreferenceInput("system")).toBe("system");
    expect(parseLocalePreferenceInput("auto")).toBe("system");
    expect(parseLocalePreferenceInput("zh-hant")).toBe("zh-TW");
    expect(parseLocalePreferenceInput("pt")).toBe("pt-BR");
    expect(parseLocalePreferenceInput("JA_JP.UTF-8")).toBe("ja");
    expect(parseLocalePreferenceInput("invalid-xx")).toBeNull();

    // Preference resolution
    expect(resolveLocalePreference("en", ["zh-CN"])).toBe("en");
    expect(resolveLocalePreference("ja", ["en-US"])).toBe("ja");
    expect(resolveLocalePreference("system", ["en-GB"])).toBe("en");
    expect(resolveLocalePreference("system", ["zh_Hans_CN.UTF-8"])).toBe("zh-CN");
    expect(resolveLocalePreference("system", ["zh_TW.UTF-8"])).toBe("zh-TW");
    expect(resolveLocalePreference("system", ["ko_KR.UTF-8"])).toBe("ko");

    const store = new Map<string, string>();
    const prevStorage = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
        removeItem: (k: string) => store.delete(k),
      },
    });
    try {
      store.set("ramulus.workbench.v1", JSON.stringify({ state: { prefs: { locale: "ja" } } }));
      expect(resolveSavedLocale("ramulus.workbench.v1", ["zh-CN"])).toBe("ja");

      store.set("ramulus.workbench.v1", JSON.stringify({ state: { prefs: { locale: "system" } } }));
      expect(resolveSavedLocale("ramulus.workbench.v1", ["de-DE"])).toBe("de");
      expect(resolveSavedLocale("ramulus.workbench.v1", ["zh-TW"])).toBe("zh-TW");

      store.set("ramulus.workbench.remote.v1", JSON.stringify({ prefs: { locale: "pt-BR" } }));
      expect(resolveSavedLocale("ramulus.workbench.remote.v1", ["zh-CN"])).toBe("pt-BR");
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: prevStorage });
    }
  });

  it("formats lists, clauses, dates, numbers, relative timestamps, countdowns, and collation across all 10 locales", () => {
    expect(formatList(["A", "B", "C"], "zh-CN")).toBe("A、B、C");
    expect(formatList(["A", "B", "C"], "zh-TW")).toContain("、");
    expect(formatList(["A", "B", "C"], "ja")).toBe("A、B、C");
    expect(formatList(["A", "B", "C"], "en")).toBe("A, B, C");

    expect(joinLocalizedClauses(["alpha", "beta"], "zh-CN", "comma")).toBe("alpha，beta");
    expect(joinLocalizedClauses(["alpha", "beta"], "zh-TW", "comma")).toBe("alpha，beta");
    expect(joinLocalizedClauses(["alpha", "beta"], "ja", "comma")).toBe("alpha、beta");
    expect(joinLocalizedClauses(["alpha", "beta"], "en", "comma")).toBe("alpha, beta");
    expect(joinLocalizedClauses(["alpha", "beta"], "zh-CN", "semicolon")).toBe("alpha；beta");
    expect(joinLocalizedClauses(["alpha", "beta"], "en", "semicolon")).toBe("alpha; beta");

    const now = 1_700_000_000_000;
    for (const locale of LOCALES) {
      expect(formatNumber(12345, locale).length).toBeGreaterThan(0);
      expect(formatDateTime(now, locale).length).toBeGreaterThan(0);
      expect(formatDate(now, locale).length).toBeGreaterThan(0);
      expect(formatTime(now, locale).length).toBeGreaterThan(0);
      expect(formatRelativeShort(now - 10_000, locale, now).length).toBeGreaterThan(0);
      expect(formatRelativeShort(now - 5 * 60_000, locale, now)).toContain("5");
      expect(formatCountdown(90 * 60_000, locale)).toContain("1");
      expect(compareLocale("alpha", "beta", locale)).toBeLessThan(0);
    }

    expect(formatRelativeShort(now - 10_000, "zh-CN", now)).toBe("刚刚");
    expect(formatRelativeShort(now - 10_000, "zh-TW", now)).toBe("剛剛");
    expect(formatRelativeShort(now - 10_000, "en", now)).toBe("Just now");
    expect(formatRelativeShort(now - 10_000, "ja", now)).toBe("たった今");
    expect(formatRelativeShort(now - 10_000, "ko", now)).toBe("방금");
    expect(formatRelativeShort(now - 5 * 60_000, "zh-CN", now)).toBe("5 分钟前");
    expect(formatRelativeShort(now - 5 * 60_000, "en", now)).toBe("5m");
    expect(formatCountdown(90 * 60_000, "en")).toContain("1h");
  });

  it("keeps built-in rail labels within the fixed 54px destination rail width budget across all 10 locales", () => {
    const estimateRailEm = (text: string) => {
      let em = 0;
      for (const ch of text) {
        if (/[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/.test(ch)) em += 1.0;
        else if (/[WMmwЖШЩЮФМДжшщюфмд]/.test(ch)) em += 0.85;
        else if (/[ilIjtfr1.,'\s-]/.test(ch)) em += 0.38;
        else em += 0.62;
      }
      return em;
    };

    const itemKeys = [
      "rail.workbench.short",
      "rail.computer.short",
      "rail.history.short",
      "rail.plans.short",
      "rail.spec",
      "rail.library.short",
      "rail.companion.short",
    ] as const;

    for (const locale of LOCALES) {
      for (const key of itemKeys) {
        const text = catalogs[locale][key];
        expect(
          estimateRailEm(text),
          `${locale} "${key}" ("${text}") exceeds the 44px rail item budget — shorten the rail copy instead of widening --rail-w`,
        ).toBeLessThanOrEqual(4.2);
      }
    }
  });
});

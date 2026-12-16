import { createHostStore } from "@ramulus/client";
import { LOCALE_META, LOCALES } from "@ramulus/i18n/runtime";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { Workbench } from "../Workbench.tsx";
import { matchesLocaleSearch } from "./LanguagePicker.tsx";

afterEach(cleanup);

function setViewport(width: number, height: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}

describe("Language Picker UI/UX & multilingual switching", () => {
  it("matches cross-language autonyms, exonyms, BCP-47 codes, and folded diacritics", () => {
    expect(matchesLocaleSearch(LOCALE_META.ja, "Japanese", "日本語")).toBe(true);
    expect(matchesLocaleSearch(LOCALE_META.ja, "Japanese", "nihongo")).toBe(true);
    expect(matchesLocaleSearch(LOCALE_META.es, "Spanish", "espanol")).toBe(true);
    expect(matchesLocaleSearch(LOCALE_META.fr, "French", "francais")).toBe(true);
    expect(matchesLocaleSearch(LOCALE_META.de, "German", "deutsch")).toBe(true);
    expect(matchesLocaleSearch(LOCALE_META["pt-BR"], "Portuguese (Brazil)", "portugues")).toBe(true);
    expect(matchesLocaleSearch(LOCALE_META.ru, "Russian", "русский")).toBe(true);
    expect(matchesLocaleSearch(LOCALE_META["zh-TW"], "Traditional Chinese", "繁體")).toBe(true);
    expect(matchesLocaleSearch(LOCALE_META.ko, "Korean", "한국어")).toBe(true);
    expect(matchesLocaleSearch(LOCALE_META.ja, "Japanese", "deutsch")).toBe(false);
  });

  it("opens LanguagePickerSheet from Settings, searches across scripts, switches live to ja/zh-TW/ko, and updates script-accurate font stacks", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Open Settings › General via Account menu
      fireEvent.click(screen.getByRole("button", { name: "账户与设置" }));
      fireEvent.click(screen.getByRole("menuitem", { name: /设置/ }));
      const settingsDlg = await screen.findByRole("dialog", { name: "设置" }, { timeout: 5000 });

      // Click the LanguagePickerTrigger in General settings (GeneralPage is lazy-loaded)
      const langTrigger = await waitFor(
        () => {
          const el = settingsDlg.querySelector<HTMLButtonElement>(".lang-trigger");
          expect(el).toBeTruthy();
          return el as HTMLButtonElement;
        },
        { timeout: 5000 },
      );
      expect(langTrigger.getAttribute("aria-haspopup")).toBe("dialog");
      fireEvent.click(langTrigger);

      // Tier-3 LanguagePickerSheet opens inside the Settings stage
      const sheet = await within(settingsDlg).findByRole("dialog", { name: "界面语言" });
      const radios = within(sheet).getAllByRole("radio");
      // 1 "Follow System" + 10 concrete locale cards = 11
      expect(radios).toHaveLength(LOCALES.length + 1);

      // Verify per-card lang attribute renders each autonym with its own script tag
      for (const locale of LOCALES) {
        const meta = LOCALE_META[locale];
        const autonymEl = sheet.querySelector(`[lang="${locale}"]`);
        expect(autonymEl?.textContent).toContain(meta.autonym);
      }

      // Cross-language search finds Japanese even while UI is in zh-CN
      const searchInput = within(sheet).getByRole("searchbox");
      fireEvent.change(searchInput, { target: { value: "日本語" } });
      expect(within(sheet).getByRole("radio", { name: /日本語/ })).toBeTruthy();
      expect(within(sheet).queryByRole("radio", { name: /Deutsch/ })).toBeNull();

      // Switch to Japanese -> updates <html lang="ja"> and applies Hiragino Sans CJK stack
      await act(async () => {
        fireEvent.click(within(sheet).getByRole("radio", { name: /日本語/ }));
      });
      await waitFor(() => expect(document.documentElement.lang).toBe("ja"));
      await waitFor(() =>
        expect(document.documentElement.style.getPropertyValue("--font-sans")).toContain("Hiragino Sans"),
      );

      // Reopen sheet (now in Japanese!) and search for Traditional Chinese via "zh-TW"
      const jaTrigger = settingsDlg.querySelector<HTMLButtonElement>(".lang-trigger");
      expect(jaTrigger).toBeTruthy();
      fireEvent.click(jaTrigger as HTMLButtonElement);
      const jaSheet = await within(settingsDlg).findByRole("dialog");
      fireEvent.change(within(jaSheet).getByRole("searchbox"), { target: { value: "zh-TW" } });
      await act(async () => {
        fireEvent.click(within(jaSheet).getByRole("radio", { name: /繁體中文/ }));
      });
      await waitFor(() => expect(document.documentElement.lang).toBe("zh-TW"));
      await waitFor(() =>
        expect(document.documentElement.style.getPropertyValue("--font-sans")).toContain("PingFang TC"),
      );

      // Switch to Korean and verify Apple SD Gothic Neo font stack
      const twTrigger = settingsDlg.querySelector<HTMLButtonElement>(".lang-trigger");
      expect(twTrigger).toBeTruthy();
      fireEvent.click(twTrigger as HTMLButtonElement);
      const twSheet = await within(settingsDlg).findByRole("dialog");
      fireEvent.change(within(twSheet).getByRole("searchbox"), { target: { value: "한국어" } });
      await act(async () => {
        fireEvent.click(within(twSheet).getByRole("radio", { name: /한국어/ }));
      });
      await waitFor(() => expect(document.documentElement.lang).toBe("ko"));
      await waitFor(() =>
        expect(document.documentElement.style.getPropertyValue("--font-sans")).toContain("Apple SD Gothic Neo"),
      );
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("supports multilingual language switching directly from the Command Palette (⌘K)", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      fireEvent.keyDown(window, { key: "k", ctrlKey: true });
      await vi.dynamicImportSettled();
      const palette = await screen.findByRole("dialog", {}, { timeout: 5_000 });
      const input = within(palette).getByRole("combobox");
      fireEvent.change(input, { target: { value: "Deutsch" } });

      const deOption = await within(palette).findByText(/Deutsch/);
      await act(async () => {
        fireEvent.click(deOption);
      });
      await waitFor(() => expect(document.documentElement.lang).toBe("de"));
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("opens LanguageBottomSheet from the Mobile More hub at 390×844", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Open the Mobile More tab in the bottom navigation
      const nav = document.querySelector<HTMLElement>(".mob-bnav");
      expect(nav).toBeTruthy();
      const moreBtn = within(nav as HTMLElement).getByRole("button", { name: "更多" });
      fireEvent.click(moreBtn);

      const mobLangBtn = await waitFor(() => {
        const el = document.querySelector<HTMLButtonElement>(".mob-lang-btn");
        expect(el).toBeTruthy();
        return el as HTMLButtonElement;
      });
      fireEvent.click(mobLangBtn);

      const sheet = await screen.findByRole("dialog", { name: "界面语言" });
      fireEvent.change(within(sheet).getByRole("searchbox"), { target: { value: "English" } });
      await act(async () => {
        fireEvent.click(within(sheet).getByRole("radio", { name: /English/ }));
      });
      await waitFor(() => expect(document.documentElement.lang).toBe("en"));
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });
});

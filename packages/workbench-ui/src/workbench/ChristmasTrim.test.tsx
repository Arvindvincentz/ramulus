// @vitest-environment happy-dom
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { ChristmasTrim } from "./ChristmasTrim.tsx";

const key = "ramulus.christmas.dismissed";

function mount() {
  return render(
    <I18nProvider i18n={createI18n("en")}>
      <ChristmasTrim />
    </I18nProvider>,
  );
}

afterEach(() => {
  cleanup();
  localStorage.removeItem(key);
  vi.useRealTimers();
});

it("appears at local midnight on Dec 24 and leaves at midnight on Dec 26 without a reload", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 23, 23, 59, 59));
  const view = mount();
  expect(view.queryByRole("button")).toBeNull();
  act(() => vi.advanceTimersByTime(1000));
  expect(view.getByRole("button").getAttribute("data-tip")).toMatch(/permanently/);
  act(() => vi.advanceTimersByTime(48 * 60 * 60 * 1000 - 1));
  expect(view.queryByRole("button")).toBeTruthy();
  act(() => vi.advanceTimersByTime(1));
  expect(view.queryByRole("button")).toBeNull();
  expect(vi.getTimerCount()).toBe(0);
});

it.each([2025, 2027])("stays hidden on both Christmas dates in %i without an opt-out", (year) => {
  vi.useFakeTimers();
  for (const day of [24, 25]) {
    vi.setSystemTime(new Date(year, 11, day, 12));
    const view = mount();
    expect(view.queryByRole("button")).toBeNull();
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  }
});

it("rechecks the local date after suspension and listens for another window's opt-out", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 10, 24));
  const view = mount();
  expect(view.queryByRole("button")).toBeNull();
  vi.setSystemTime(new Date(2026, 11, 25));
  fireEvent(document, new Event("visibilitychange"));
  expect(view.queryByRole("button")).toBeTruthy();
  localStorage.setItem(key, "1");
  fireEvent(window, new StorageEvent("storage", { key, newValue: "1" }));
  expect(view.queryByRole("button")).toBeNull();
});

it("dismisses every pane in one click and remembers the choice on Christmas Day", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 24));
  const view = mount();
  mount();
  const buttons = view.getAllByRole("button", { name: /Hide Christmas decorations/ });
  expect(buttons).toHaveLength(2);
  fireEvent.click(buttons[0]!);
  expect(view.queryByRole("button")).toBeNull();
  expect(localStorage.getItem(key)).toBe("1");
  cleanup();
  vi.setSystemTime(new Date(2026, 11, 25));
  expect(mount().queryByRole("button")).toBeNull();
});

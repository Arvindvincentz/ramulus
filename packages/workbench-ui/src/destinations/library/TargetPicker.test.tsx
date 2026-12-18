import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import { OverlayLayer, OverlayProvider } from "../../ui/overlays.tsx";
import { TargetPicker, type TargetPickerOption } from "./TargetPicker.tsx";

afterEach(cleanup);
const i18n = createI18n("en");

const options: TargetPickerOption[] = [
  { executor: "codex", label: "Codex", enabled: true, state: "inherited" },
  { executor: "claude", label: "Claude", enabled: false, state: "override-off" },
  { executor: "pi", label: "Pi", enabled: true, reason: "Not installed" },
  { executor: "agy", label: "AGY", enabled: false, reason: "Not supported" },
  { executor: "omp", label: "OMP", enabled: true, fixed: true, state: "shared" },
  { executor: "custom", label: "Custom", enabled: false, hint: "Session only" },
];

function mount(initial = options, inline = false) {
  const onToggle = vi.fn();
  const onBatch = vi.fn();
  const onReview = vi.fn();
  const onInherit = vi.fn();
  function picker(current: TargetPickerOption[]) {
    return (
      <I18nProvider i18n={i18n}>
        <OverlayProvider>
          <TargetPicker
            inline={inline}
            options={current}
            label="Agents for Calendar"
            onToggle={onToggle}
            onBatch={onBatch}
            onReview={onReview}
            onInherit={onInherit}
          />
          <OverlayLayer />
        </OverlayProvider>
      </I18nProvider>
    );
  }
  const view = render(picker(initial));
  return {
    onToggle,
    onBatch,
    onReview,
    onInherit,
    update: (current: TargetPickerOption[]) => view.rerender(picker(current)),
  };
}

const summary = () => screen.getByRole("button", { name: /Agents for Calendar/ });

describe("Library target picker", () => {
  it("counts every target, enables only assignable ones and lets the user remove stale assignments", () => {
    const { onToggle, onBatch, update } = mount();
    expect(summary().getAttribute("aria-label")).toContain("3 of 5 selected");
    fireEvent.click(screen.getByRole("button", { name: "Assign to all 3 available Agents" }));
    expect(onBatch).toHaveBeenCalledWith(true);
    const fan = within(screen.getByRole("toolbar"));
    expect(fan.queryByRole("button", { name: /AGY/ })).toBeNull();
    fireEvent.click(fan.getByRole("button", { name: /OMP/ }));
    expect(onToggle).not.toHaveBeenCalled();
    fireEvent.click(fan.getByRole("button", { name: /Pi/ }));
    expect(onToggle).toHaveBeenCalledWith("pi", false);
    update(options.map((o) => (o.reason ? o : { ...o, enabled: true })));
    fireEvent.click(screen.getByRole("button", { name: "Remove from 4 Agents" }));
    expect(onBatch).toHaveBeenLastCalledWith(false);
  });

  it("keeps the named list live during search, rapid changes and sync recovery", () => {
    const { onToggle, onReview, update } = mount();
    fireEvent.click(summary());
    const sheet = within(screen.getByRole("dialog"));
    expect(sheet.getByRole("status").textContent).toBe("3 of 5 selected");
    const search = sheet.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "CUSTOM" } });
    expect(sheet.getAllByRole("switch")).toHaveLength(1);
    expect(sheet.queryByRole("button", { name: /Assign to all/ })).toBeNull();
    fireEvent.click(sheet.getByRole("switch"));
    expect(onToggle).toHaveBeenCalledWith("custom", true);
    update(options.map((o) => (o.executor === "custom" ? { ...o, enabled: true, pending: true } : o)));
    const selected = sheet.getByRole("switch");
    expect(selected.getAttribute("aria-checked")).toBe("true");
    expect(selected.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(selected);
    expect(onToggle).toHaveBeenLastCalledWith("custom", false);
    update(options.map((o) => (o.executor === "custom" ? { ...o, problem: "File conflict" } : o)));
    expect(sheet.getByText("File conflict")).toBeTruthy();
    fireEvent.click(sheet.getByRole("button", { name: "Review configuration issues" }));
    expect(onReview).toHaveBeenCalledOnce();
    expect(summary().getAttribute("aria-expanded")).toBe("false");
  });

  it("selects directly in a wizard with a stable total while filtering", () => {
    const { onToggle, update } = mount(options, true);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getAllByRole("switch")).toHaveLength(options.length);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "custom" } });
    fireEvent.click(screen.getByRole("switch"));
    expect(onToggle).toHaveBeenCalledWith("custom", true);
    update(options.map((item) => (item.executor === "custom" ? { ...item, enabled: true } : item)));
    expect(screen.getByRole("status").textContent).toBe("4 of 5 selected");
    expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe("true");
  });

  it("distinguishes indirect visibility from direct assignment and clears search", () => {
    const { onToggle } = mount([
      { executor: "codex", label: "Codex", enabled: false, via: "shared" },
      { executor: "claude", label: "Claude", enabled: true, via: "parent" },
    ]);
    const fan = within(screen.getByRole("toolbar"));
    const shared = fan.getByRole("button", { name: /Codex.*Shared folder/ });
    expect(shared.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(summary());
    const sheet = within(screen.getByRole("dialog"));
    const search = sheet.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "codex" } });
    const toggle = sheet.getByRole("switch", { name: /Codex.*Shared folder/ });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledWith("codex", true);
    fireEvent.keyDown(search, { key: "Escape" });
    expect(sheet.getByRole("switch", { name: /Claude.*parent Agent/ })).toBeTruthy();
  });

  it("restores scope inheritance and shows unavailable reasons", () => {
    const { onInherit } = mount();
    fireEvent.click(summary());
    const sheet = within(screen.getByRole("dialog"));
    expect(sheet.getByRole("switch", { name: /AGY.*Not supported/ }).hasAttribute("disabled")).toBe(true);
    expect(sheet.getByRole("switch", { name: /Pi.*Not installed/ }).hasAttribute("disabled")).toBe(false);
    fireEvent.click(sheet.getByRole("button", { name: "Use global setting for Claude" }));
    expect(onInherit).toHaveBeenCalledWith("claude");
  });

  it("groups named profiles and lets arrow keys traverse the fan without changing a selection", () => {
    const { onToggle } = mount([...options, { executor: "codex-work", label: "Work", enabled: false, logo: "codex" }]);
    const buttons = within(screen.getByRole("toolbar")).getAllByRole("button");
    expect(buttons).toHaveLength(5);
    const first = buttons[0] as HTMLButtonElement;
    expect(first.getAttribute("aria-pressed")).toBe("mixed");
    first.focus();
    fireEvent.keyDown(first, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(buttons.at(-1));
    fireEvent.click(first);
    expect(onToggle).not.toHaveBeenCalled();
    const sheet = within(screen.getByRole("dialog"));
    expect(sheet.getAllByRole("switch")).toHaveLength(2);
    fireEvent.click(sheet.getByRole("switch", { name: "Work" }));
    expect(onToggle).toHaveBeenCalledWith("codex-work", true);
  });
});

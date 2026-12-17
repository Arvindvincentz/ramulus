// @vitest-environment happy-dom
import type { ComputerTarget } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { QuickPicker } from "./QuickPicker.tsx";

const i18n = createI18n("en");
const first: ComputerTarget = {
  id: "window:7",
  kind: "window",
  pid: 400,
  appName: "Notes",
  label: "Planning",
  windowId: 7,
  displayId: null,
  detail: null,
  spaceId: 1,
  onCurrentSpace: true,
  backgroundCapable: true,
  geometryEpoch: 2,
  bounds: { x: 0, y: 0, width: 1280, height: 720 },
};
const second: ComputerTarget = { ...first, id: "window:8", windowId: 8, label: "Checklist" };
const display: ComputerTarget = {
  ...first,
  id: "display:4",
  kind: "display",
  windowId: null,
  appName: null,
  pid: null,
  displayId: 4,
  label: "Studio Monitor",
};

function setup(targets = [first, second, display], initial: ComputerTarget | null = null, disabled = false) {
  const commit = vi.fn();
  function Harness() {
    const [selected, setSelected] = useState(initial);
    return (
      <I18nProvider i18n={i18n}>
        <QuickPicker
          targets={targets}
          selected={selected}
          disabled={disabled}
          onSelect={(item) => {
            commit(item);
            setSelected(item);
          }}
        />
      </I18nProvider>
    );
  }
  render(<Harness />);
  return commit;
}
afterEach(cleanup);

describe("Studio target picker", () => {
  it("moves keyboard focus without committing a target and restores focus after a change", () => {
    const commit = setup();
    const search = screen.getByRole("searchbox");
    fireEvent.keyDown(search, { key: "ArrowDown" });
    const one = screen.getByRole("radio", { name: /Planning/ });
    expect(document.activeElement).toBe(one);
    fireEvent.keyDown(one, { key: "ArrowRight" });
    const two = screen.getByRole("radio", { name: /Checklist/ });
    expect(document.activeElement).toBe(two);
    expect(commit).not.toHaveBeenCalled();
    fireEvent.click(two);
    expect(commit).toHaveBeenCalledWith(second);
    const summary = screen.getByRole("button", { name: /Checklist.*Change/ });
    expect(document.activeElement).toBe(summary);
    fireEvent.click(summary);
    const reopened = screen.getByRole("searchbox");
    expect(document.activeElement).toBe(reopened);
    fireEvent.change(reopened, { target: { value: "not here" } });
    expect(screen.getByRole("status").textContent).toContain("No matches");
    fireEvent.keyDown(reopened, { key: "Escape" });
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    fireEvent.keyDown(reopened, { key: "Escape" });
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(commit).toHaveBeenCalledOnce();
  });
  it("scopes search by kind and requires an unambiguous match before Enter", () => {
    const commit = setup();
    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "NOTES" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(commit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Displays/ }));
    expect(screen.getAllByRole("radio")).toHaveLength(1);
    fireEvent.change(search, { target: { value: "4" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(commit).toHaveBeenCalledWith(display);
    expect(screen.getByRole("button", { name: /Studio Monitor.*#4.*1,280.*720/ })).toBeTruthy();
  });
  it("does not reuse a recycled window ID belonging to another process", () => {
    const commit = setup([{ ...first, pid: 999 }], first);
    expect(screen.getByRole("radio").getAttribute("aria-checked")).toBe("false");
    expect(commit).not.toHaveBeenCalled();
  });
  it("does not silently select the only display or allow changes during countdown", () => {
    const commit = setup([display], null, true);
    const card = screen.getByRole("radio");
    expect(card.hasAttribute("disabled")).toBe(true);
    fireEvent.click(card);
    expect(commit).not.toHaveBeenCalled();
  });
});

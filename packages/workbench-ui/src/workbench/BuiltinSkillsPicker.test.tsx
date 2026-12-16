import { createHostStore } from "@ramulus/client";
import { BUILTIN_GENERAL_SKILL_SLUGS, type BuiltinSkillsPolicy, DEFAULT_BUILTIN_SKILLS_POLICY } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { type ReactNode, useEffect, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { DraftBuiltinSkillsChip } from "./BuiltinSkillsPicker.tsx";

afterEach(() => cleanup());

function Harness({
  initialPolicy = DEFAULT_BUILTIN_SKILLS_POLICY,
  onChangeSpy,
}: {
  initialPolicy?: BuiltinSkillsPolicy;
  onChangeSpy?: (next: BuiltinSkillsPolicy) => void;
}) {
  const [client] = useState(() => createFixtureClient({ latencyMs: 0, script: false }));
  const [store] = useState(() => createHostStore(client));
  const [ui] = useState(() => createUiStore(null));
  const [i18n] = useState(() => createI18n("en"));
  const [policy, setPolicy] = useState<BuiltinSkillsPolicy>(initialPolicy);
  const [globalDefault, setGlobalDefault] = useState<BuiltinSkillsPolicy>(DEFAULT_BUILTIN_SKILLS_POLICY);

  useEffect(() => {
    void store.start();
    return () => {
      store.stop();
      client.dispose();
    };
  }, [client, store]);

  const props = {
    policy,
    globalDefault,
    onChange: (next: BuiltinSkillsPolicy) => {
      setPolicy(next);
      onChangeSpy?.(next);
    },
    onResetToGlobal: () => setPolicy(globalDefault),
  };

  return (
    <HostProvider store={store}>
      <UiContext.Provider value={ui}>
        <I18nProvider i18n={i18n}>
          <OverlayProvider>
            <TestShell host={store} ui={ui}>
              <DraftBuiltinSkillsChip {...props} onSavedAsGlobal={setGlobalDefault} />
            </TestShell>
          </OverlayProvider>
        </I18nProvider>
      </UiContext.Provider>
    </HostProvider>
  );
}

function TestShell({
  host,
  ui,
  children,
}: {
  host: ReturnType<typeof createHostStore>;
  ui: ReturnType<typeof createUiStore>;
  children: ReactNode;
}) {
  const overlays = useOverlays();
  return (
    <ShellContext.Provider value={{ host, ui, platform: webPlatform, overlays } as never}>
      {children}
      <OverlayLayer />
    </ShellContext.Provider>
  );
}

describe("BuiltinSkillsPicker", () => {
  it("opens popover from NewAgent tray chip, toggles individual and master switches, and resets/saves global default", async () => {
    const onChange = vi.fn();
    render(<Harness onChangeSpy={onChange} />);

    const total = BUILTIN_GENERAL_SKILL_SLUGS.length;
    const trigger = screen.getByRole("button", {
      name: new RegExp(`Built-in skills: ${total} of ${total} enabled`, "i"),
    });
    fireEvent.click(trigger);

    const dialog = await screen.findByRole("dialog");
    for (const slug of BUILTIN_GENERAL_SKILL_SLUGS) {
      expect(dialog.querySelector(`[data-builtin-toggle="${slug}"]`)).toBeTruthy();
    }

    // Turn off ramulus-genui
    const genuiRow = screen.getByRole("switch", { name: /Interactive GenUI/i });
    expect(genuiRow.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(genuiRow);
    expect(onChange).toHaveBeenLastCalledWith({ enabled: true, disabled: ["ramulus-genui"] });
    expect(genuiRow.getAttribute("aria-checked")).toBe("false");

    // Trigger reflects partial count (total-1)/total
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: new RegExp(`Built-in skills: ${total - 1} of ${total} enabled`, "i") }),
      ).toBeTruthy();
    });

    // Save as global default button appears when overriding global default
    const saveDefaultBtn = screen.getByRole("button", { name: /Set as default/i });
    fireEvent.click(saveDefaultBtn);
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: /Set as default/i })).toBeNull();
    });

    // Master switch turns all built-ins off
    const masterSwitch = screen.getByRole("switch", { name: /Toggle all built-in skills/i });
    fireEvent.click(masterSwitch);
    expect(onChange).toHaveBeenLastCalledWith({ enabled: false, disabled: [] });
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: new RegExp(`Built-in skills: 0 of ${total} enabled`, "i") }),
      ).toBeTruthy();
    });

    // Turning one skill ON while master is OFF enables only that skill
    const browserRow = dialog.querySelector<HTMLButtonElement>('[data-builtin-toggle="ramulus-browser"]')!;
    fireEvent.click(browserRow);
    expect(onChange).toHaveBeenLastCalledWith({
      enabled: true,
      disabled: BUILTIN_GENERAL_SKILL_SLUGS.filter((s) => s !== "ramulus-browser").sort(),
    });
  });

  it("keeps all toggles off when the draft disables built-in skills", async () => {
    render(<Harness initialPolicy={{ enabled: false, disabled: [] }} />);
    const total = BUILTIN_GENERAL_SKILL_SLUGS.length;
    const chip = screen.getByRole("button", { name: new RegExp(`Built-in skills: 0 of ${total} enabled`, "i") });
    expect(chip.className).toContain("is-off");
    fireEvent.click(chip);
    const dialog = await screen.findByRole("dialog");
    const skillToggles = [...dialog.querySelectorAll("[data-builtin-toggle]")];
    expect(skillToggles).toHaveLength(BUILTIN_GENERAL_SKILL_SLUGS.length);
    expect(skillToggles.every((toggle) => toggle.getAttribute("aria-checked") === "false")).toBe(true);
  });
});

import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import { BrowserCaptureDock, type BrowserCaptureDockProps } from "./BrowserCaptureDock.tsx";
import type { BrowserCaptureDockHandle } from "./types.ts";

afterEach(cleanup);

it("copies the selected element with C, Ctrl+C and Cmd+C while keeping the capture surface focused", () => {
  const onCopyGrab = vi.fn();
  const onInspectLock = vi.fn();
  const keyboardActive = vi.fn(() => true);
  const noop = () => {};
  const props: BrowserCaptureDockProps = {
    mode: "grab",
    url: "http://localhost/",
    scale: 0.8,
    keyboardActive,
    dockHost: null,
    canSendToAgent: false,
    hovered: null,
    locked: {
      tagName: "article",
      id: "selected",
      classes: [],
      selector: "#selected",
      role: "",
      ariaLabel: "",
      text: "Selected article",
      outerHtml: '<article id="selected">Selected article</article>',
      rect: { x: 20, y: 40, width: 180, height: 60 },
      styles: {
        fontFamily: "",
        fontSize: "",
        fontWeight: "",
        color: "",
        backgroundColor: "",
        display: "",
        padding: "",
        borderRadius: "",
      },
      ancestors: [{ selector: "#selected", tagName: "article" }],
      depth: 0,
    },
    annotations: [],
    drawSnapshot: null,
    onModeChange: noop,
    onInspectHover: noop,
    onInspectLock,
    onUnlock: noop,
    onWalkAncestor: noop,
    onCopyGrab,
    onScreenshotGrab: noop,
    onAddAnnotation: noop,
    onDeleteAnnotation: noop,
    onClearAnnotations: noop,
    onCopyAnnotations: noop,
    onCopyDrawing: noop,
    onSaveDrawing: noop,
    onScreenshotViewport: noop,
    onSendToAgent: noop,
    onClose: noop,
  };
  const i18n = createI18n("en");
  const { container } = render(
    <I18nProvider i18n={i18n}>
      <input aria-label="Address" />
      <BrowserCaptureDock {...props} />
    </I18nProvider>,
  );
  const surface = container.querySelector<HTMLElement>(".wbb-hit-surface");
  const box = container.querySelector<HTMLElement>(".wbb-grab-box.is-locked");
  if (!surface || !box) throw new Error("Expected a locked selection");

  expect(box.style.left).toBe("16px");
  expect(box.style.top).toBe("32px");
  expect(document.activeElement).toBe(surface);
  fireEvent.keyDown(surface, { key: "c", ctrlKey: true });
  fireEvent.keyDown(surface, { key: "c", metaKey: true });
  fireEvent.keyDown(surface, { key: "c" });
  fireEvent.keyDown(surface, { key: "c", ctrlKey: true, repeat: true });
  fireEvent.keyDown(screen.getByRole("textbox", { name: "Address" }), { key: "c", ctrlKey: true });
  keyboardActive.mockReturnValue(false);
  fireEvent.keyDown(surface, { key: "c", ctrlKey: true });
  expect(onCopyGrab).toHaveBeenCalledTimes(3);
  expect(onInspectLock).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(surface);
  expect(box.style.left).toBe("16px");
  expect(box.style.top).toBe("32px");
});

it("updates the hover overlay imperatively via ref across rapid element sweeps without parent re-renders", () => {
  const noop = () => {};
  const dockRef = createRef<BrowserCaptureDockHandle>();
  const i18n = createI18n("en");
  const { container } = render(
    <I18nProvider i18n={i18n}>
      <BrowserCaptureDock
        ref={dockRef}
        mode="grab"
        url="http://localhost/"
        scale={1}
        keyboardActive={() => true}
        dockHost={null}
        canSendToAgent={false}
        locked={null}
        annotations={[]}
        drawSnapshot={null}
        onModeChange={noop}
        onInspectHover={noop}
        onInspectLock={noop}
        onUnlock={noop}
        onWalkAncestor={noop}
        onCopyGrab={noop}
        onScreenshotGrab={noop}
        onAddAnnotation={noop}
        onDeleteAnnotation={noop}
        onClearAnnotations={noop}
        onCopyAnnotations={noop}
        onCopyDrawing={noop}
        onSaveDrawing={noop}
        onScreenshotViewport={noop}
        onSendToAgent={noop}
        onClose={noop}
      />
    </I18nProvider>,
  );

  const hoverBox = container.querySelector<HTMLElement>(".wbb-grab-box.is-hover");
  const hoverHud = container.querySelector<HTMLElement>(".wbb-grab-hud.is-hover");
  if (!hoverBox || !hoverHud) throw new Error("Expected imperative hover overlay elements");
  expect(hoverBox.dataset.visible).toBe("false");

  for (let i = 1; i <= 50; i += 1) {
    dockRef.current?.setHoverHit({
      tagName: "button",
      selector: `#btn-${i}`,
      rect: { x: i * 4, y: i * 2, width: 120, height: 32 },
    });
  }

  expect(hoverBox.dataset.visible).toBe("true");
  expect(hoverBox.style.transform).toBe("translate3d(200px, 100px, 0)");
  expect(hoverBox.style.width).toBe("120px");
  expect(hoverBox.style.height).toBe("32px");
  expect(hoverHud.dataset.visible).toBe("true");
  expect(hoverHud.textContent).toContain("#btn-50");
  expect(hoverHud.textContent).toContain("120 × 32");

  dockRef.current?.setHoverHit(null);
  expect(hoverBox.dataset.visible).toBe("false");
  expect(hoverHud.dataset.visible).toBe("false");
});

it("shows structured locked inspector bar with interactive DOM stepper & unlock, and switches between auto-copy and manual copy status", () => {
  const noop = () => {};
  const onWalkAncestor = vi.fn();
  const onUnlock = vi.fn();
  const locked = {
    tagName: "button",
    id: "create-companion",
    classes: ["companion-list-add-btn"],
    selector: "button.companion-list-add-btn",
    role: "button",
    ariaLabel: "",
    text: "New Companion",
    outerHtml: '<button class="companion-list-add-btn">New Companion</button>',
    rect: { x: 10, y: 20, width: 200, height: 36 },
    styles: {
      fontFamily: "",
      fontSize: "",
      fontWeight: "",
      color: "",
      backgroundColor: "",
      display: "",
      padding: "",
      borderRadius: "",
    },
    ancestors: [
      { selector: "button.companion-list-add-btn", tagName: "button" },
      { selector: "div.companion-list", tagName: "div" },
    ],
    depth: 0,
  };
  const baseProps: BrowserCaptureDockProps = {
    mode: "grab",
    url: "http://localhost:4317/",
    scale: 1,
    keyboardActive: () => true,
    dockHost: null,
    canSendToAgent: true,
    locked: null,
    annotations: [],
    drawSnapshot: null,
    onModeChange: noop,
    onInspectHover: noop,
    onInspectLock: noop,
    onUnlock,
    onWalkAncestor,
    onCopyGrab: noop,
    onScreenshotGrab: noop,
    onAddAnnotation: noop,
    onDeleteAnnotation: noop,
    onClearAnnotations: noop,
    onCopyAnnotations: noop,
    onCopyDrawing: noop,
    onSaveDrawing: noop,
    onScreenshotViewport: noop,
    onSendToAgent: noop,
    onClose: noop,
  };
  const i18n = createI18n("en");
  const { rerender, container } = render(
    <I18nProvider i18n={i18n}>
      <BrowserCaptureDock {...baseProps} />
    </I18nProvider>,
  );
  expect(screen.getByRole("status").textContent).toContain("Click an element to select & copy");
  expect(screen.getByRole("button", { name: "Send to Agent" })).toBeTruthy();

  rerender(
    <I18nProvider i18n={i18n}>
      <BrowserCaptureDock {...baseProps} locked={locked} />
    </I18nProvider>,
  );
  expect(screen.getByRole("status").textContent).toContain("Copied");
  expect(container.querySelector(".wbb-dock-locked-sel")?.textContent).toBe("button.companion-list-add-btn");
  const parentBtn = screen.getByRole("button", { name: "Select parent element" }) as HTMLButtonElement;
  const childBtn = screen.getByRole("button", { name: "Select child element" }) as HTMLButtonElement;
  expect(parentBtn.disabled).toBe(false);
  expect(childBtn.disabled).toBe(true);
  fireEvent.click(parentBtn);
  expect(onWalkAncestor).toHaveBeenCalledWith(1);
  fireEvent.click(screen.getByRole("button", { name: /Unlock/ }));
  expect(onUnlock).toHaveBeenCalledTimes(1);

  rerender(
    <I18nProvider i18n={i18n}>
      <BrowserCaptureDock {...baseProps} locked={locked} autoCopyOnGrab={false} />
    </I18nProvider>,
  );
  expect(screen.getByRole("status").textContent).toContain("Locked");

  // Draw mode shows only the draw bar above the dock (no redundant 3rd hint pill) and exposes Save PNG in the dock.
  rerender(
    <I18nProvider i18n={i18n}>
      <BrowserCaptureDock
        {...baseProps}
        mode="draw"
        drawSnapshot={{ dataUrl: "data:image/png;base64,AA==", width: 800, height: 600 }}
      />
    </I18nProvider>,
  );
  expect(container.querySelector(".wbb-dock-hint")).toBeNull();
  expect(container.querySelector(".wbb-draw-bar")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Save PNG" })).toBeTruthy();
});

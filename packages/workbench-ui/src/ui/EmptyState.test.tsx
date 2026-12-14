import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { EmptyScene } from "./EmptyArt.tsx";
import { EmptyState } from "./EmptyState.tsx";

const ALL_SCENES: readonly EmptyScene[] = [
  "stage",
  "agent-tree",
  "changes-clean",
  "changes-nogit",
  "files",
  "search",
  "conversation",
  "companion",
  "companion-matters",
  "plans",
  "spec",
  "spec-files",
  "history",
  "library",
  "terminal",
  "offline",
  "error",
];

afterEach(cleanup);

describe("<EmptyState />", () => {
  it("renders every bespoke scene across center and right-sidebar surfaces", () => {
    for (const scene of ALL_SCENES) {
      const { container, unmount } = render(
        <EmptyState
          scene={scene}
          surface={scene === "agent-tree" ? "rail" : "stage"}
          title={`Title for ${scene}`}
          body={`Body for ${scene}`}
        />,
      );
      expect(container.querySelector(`.es[data-scene="${scene}"]`), `missing scene ${scene}`).toBeTruthy();
      expect(container.querySelector("svg"), `missing svg art for ${scene}`).toBeTruthy();
      if (scene === "companion") {
        expect(container.querySelector(".es-companion-img")).toBeTruthy();
      }
      expect(screen.getByText(`Title for ${scene}`)).toBeTruthy();
      expect(screen.getByText(`Body for ${scene}`)).toBeTruthy();
      unmount();
    }
  });

  it("generates unique SVG gradient IDs when center and right sidebar mount simultaneously", () => {
    const { container } = render(
      <>
        <EmptyState surface="doc" scene="spec" title="Center empty" />
        <EmptyState surface="rail" scene="spec" title="Right empty" />
      </>,
    );
    const ids = [...container.querySelectorAll("defs [id]")].map((el) => el.id);
    expect(ids.length).toBeGreaterThanOrEqual(12);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("propagates surface, tone, role, badge, and actions cleanly", () => {
    const { container } = render(
      <EmptyState
        surface="rail"
        scene="changes-clean"
        tone="accepted"
        role="status"
        badge={<span className="tag">Clean</span>}
        title="Working tree clean"
        body="No uncommitted changes."
        actions={<button type="button">Refresh</button>}
      />,
    );
    const root = container.querySelector(".es.es-rail");
    expect(root?.getAttribute("data-tone")).toBe("accepted");
    expect(root?.getAttribute("role")).toBe("status");
    expect(screen.getByText("Clean")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeTruthy();
  });
});

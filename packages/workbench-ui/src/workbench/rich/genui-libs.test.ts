// @vitest-environment happy-dom
import type { Chart, ChartConfiguration } from "chart.js";
import { describe, expect, it, vi } from "vitest";
import { loadOfflineGenuiLibs } from "./genui-libs.ts";

async function chartRuntime() {
  const { chart } = await loadOfflineGenuiLibs(["chart"]);
  const scope = { ramulus: { onThemeChange: vi.fn() } };
  new Function("globalThis", "window", chart!)(scope, scope);
  return scope as typeof scope & {
    Chart: typeof Chart;
    ramulus: { chart: (canvas: HTMLCanvasElement, config: ChartConfiguration) => Chart };
  };
}

function chartCanvas(markup: string) {
  // A detached card lets us drive the real Chart.js resize path without a layout engine.
  const card = document.createElement("div");
  card.innerHTML = markup;
  const canvas = card.querySelector("canvas")!;
  vi.spyOn(canvas, "getContext").mockReturnValue({
    canvas,
    setTransform: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    resetTransform: vi.fn(),
    clearRect: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  return canvas;
}

describe("GenUI chart height", () => {
  it.each(["helper", "constructor"])("keeps a heading out of repeated %s resizes", async (api) => {
    const runtime = await chartRuntime();
    const canvas = chartCanvas('<div>Latency</div><canvas height="190"></canvas>');
    const config: ChartConfiguration = {
      type: "bar",
      data: { labels: ["US", "EU"], datasets: [{ data: [42, 68] }] },
      options: { devicePixelRatio: 2, animation: false },
    };
    const chart = api === "helper" ? runtime.ramulus.chart(canvas, config) : new runtime.Chart(canvas, config);
    const card = canvas.parentElement!;
    document.body.append(card);
    try {
      chart.resize(0, 0);
      expect(canvas.style.minHeight).toBe("190px");
      expect(canvas.style.maxHeight).toBe("190px");
      let height = Number.parseFloat(canvas.style.minHeight);
      for (const width of [700, 700, 700, 320, 700]) {
        chart.resize(width, height + 34);
        height = chart.height;
        expect(height).toBe(190);
        expect(chart.width).toBe(width);
        expect(canvas.height).toBe(380);
      }
    } finally {
      chart.destroy();
      card.remove();
    }
    expect(canvas.style.minHeight).toBe("");
    expect(canvas.style.maxHeight).toBe("");
    expect(canvas.height).toBe(190);
  });

  it.each([
    ["", 240],
    ['style="height:100%"', 240],
    ['height="190" style="height:260px"', 260],
    ['height="9999"', 640],
    ['height="60"', 120],
  ] as const)("bounds the shared canvas with %s", async (attributes, expected) => {
    const { ramulus } = await chartRuntime();
    const canvas = chartCanvas(`Latency<canvas ${attributes}></canvas>`);
    const chart = ramulus.chart(canvas, { type: "bar", data: { datasets: [] } });
    try {
      expect(canvas.style.maxHeight).toBe(`${expected}px`);
    } finally {
      chart.destroy();
    }
  });

  it("leaves explicit aspect ratio sizing in control", async () => {
    const { ramulus } = await chartRuntime();
    const canvas = chartCanvas('Latency<canvas height="190"></canvas>');
    const chart = ramulus.chart(canvas, {
      type: "bar",
      data: { datasets: [] },
      options: { maintainAspectRatio: true, aspectRatio: 2 },
    });
    try {
      chart.resize(600, 400);
      expect(chart.height).toBe(300);
      expect(canvas.style.maxHeight).toBe("");
    } finally {
      chart.destroy();
    }
  });

  it("respects a dedicated chart container when its height changes", async () => {
    const { ramulus } = await chartRuntime();
    const canvas = chartCanvas("<canvas></canvas>");
    const chart = ramulus.chart(canvas, { type: "bar", data: { datasets: [] } });
    try {
      for (const height of [300, 450, 180]) {
        chart.resize(640, height);
        expect(chart.height).toBe(height);
      }
    } finally {
      chart.destroy();
    }
  });
});

// Lazy 100% offline library loader for Ramulus GenUI (`ramulus-genui`).
// Zero bytes in the initial Workbench bundle: every library (`chart`, `d3`, `katex`,
// `marked`, `react`, `three`) is loaded on demand strictly when a GenUI surface declares it.
import type { GenuiLib } from "@ramulus/core";
import { MICRO_REACT_RUNTIME_JS } from "./react-sandbox.ts";

let chartBundlePromise: Promise<string> | null = null;
let d3BundlePromise: Promise<string> | null = null;
let katexBundlePromise: Promise<string> | null = null;
let markedBundlePromise: Promise<string> | null = null;
let threeBundlePromise: Promise<string> | null = null;

/**
 * Ramulus-native Chart.js v4 adapter injected immediately after Chart.js UMD.
 * Features:
 * - Calibrated 6-hue `--chart-1..6` series colors across all 6 Ramulus palettes × light/dark
 * - Live zero-reload re-theming on `ramulus:theme` (clears Chart.js v4 `_sharedOptions`)
 * - Liquid Glass tooltips synced to `--glass-dialog` / `--glass-border`
 * - Built-in `ramulusAnnotations` plugin for dashed reference/threshold lines + value labels
 */
const RAMULUS_CHART_ADAPTER_JS = `
(function(global){
  var Chart = global.Chart;
  if (!Chart || !global.ramulus) return;
  var instances = [];

  // Chart.js observes the whole parent. When the canvas shares a card with a heading,
  // each resize would add the heading and gap to the previous canvas height. Chart.js
  // reads CSS max-height on every resize, including before it allocates a HiDPI bitmap.
  var chartHeightHints = new WeakMap();
  var previousBounds = new WeakMap();
  Chart.register({
    id: "ramulusChartHeight",
    beforeInit: function(chart) {
      var canvas = chart.canvas;
      var parent = canvas.parentElement;
      var hint = chartHeightHints.get(canvas);
      chartHeightHints.delete(canvas);
      if (!parent || !chart.options.responsive || chart.options.maintainAspectRatio) return;
      var shared = Array.prototype.some.call(parent.childNodes, function(node) {
        if (node.nodeType === 3) return Boolean(node.textContent.trim());
        return node !== canvas && node.nodeType === 1 && !node.matches("script,style,template");
      });
      if (!shared) return;

      var style = canvas.style;
      var pixels = style.height.endsWith("px") ? parseFloat(style.height) : 0;
      var height = pixels || hint || canvas.height || 240;
      var maxHeight = getComputedStyle(canvas).maxHeight;
      var limit = maxHeight.endsWith("px") ? parseFloat(maxHeight) : Infinity;
      height = Math.min(Math.max(height, 120), 640, limit);
      // A hidden staging frame may start at zero. Reserve the full height when
      // it becomes visible so it settles in one pass even after a zero-size resize.
      previousBounds.set(canvas, { minHeight: style.minHeight, maxHeight: style.maxHeight });
      style.minHeight = style.maxHeight = height + "px";
    },
    beforeDestroy: function(chart) {
      var canvas = chart.canvas;
      var bounds = previousBounds.get(canvas);
      if (!bounds) return;
      canvas.style.minHeight = bounds.minHeight;
      canvas.style.maxHeight = bounds.maxHeight;
      previousBounds.delete(canvas);
    },
  });

  function hexToRgba(color, alpha) {
    if (!color || typeof color !== "string") return "rgba(47,107,85," + alpha + ")";
    var c = color.trim();
    if (c.charAt(0) === "#") {
      var h = c.slice(1);
      if (h.length === 3) h = h[0]+h[0]+h[1]+h[1]+h[2]+h[2];
      if (h.length >= 6) {
        var r = parseInt(h.slice(0,2), 16);
        var g = parseInt(h.slice(2,4), 16);
        var b = parseInt(h.slice(4,6), 16);
        if (!isNaN(r) && !isNaN(g) && !isNaN(b)) return "rgba(" + r + "," + g + "," + b + "," + alpha + ")";
      }
    }
    var rgb = /^rgba?\\(\\s*([0-9.]+)[,\\s]+([0-9.]+)[,\\s]+([0-9.]+)/i.exec(c);
    if (rgb) {
      return "rgba(" + Math.round(Number(rgb[1])) + "," + Math.round(Number(rgb[2])) + "," + Math.round(Number(rgb[3])) + "," + alpha + ")";
    }
    return c;
  }

  var colorProbe = null;
  function resolveCanvasColor(expr, fallback) {
    if (!expr || typeof expr !== "string") return fallback || "#242a26";
    var s = expr.trim();
    if (!s) return fallback || "#242a26";
    if (s.indexOf("var(") < 0 && s.indexOf("color-mix(") < 0 && s.indexOf("oklch(") < 0) return s;
    try {
      var host = document.body || document.documentElement;
      if (!colorProbe && host) {
        colorProbe = document.createElement("span");
        colorProbe.style.cssText = "position:fixed;width:0;height:0;opacity:0;pointer-events:none;visibility:hidden";
        host.appendChild(colorProbe);
      }
      if (colorProbe) {
        colorProbe.style.color = "";
        colorProbe.style.color = s;
        var computed = getComputedStyle(colorProbe).color;
        if (computed && computed !== "rgba(0, 0, 0, 0)" && computed !== "transparent") return computed;
      }
    } catch (_) {}
    var m = /^var\\(\\s*(--[a-zA-Z0-9_-]+)/.exec(s);
    if (m && global.ramulus && global.ramulus.theme && global.ramulus.theme.tokens && global.ramulus.theme.tokens[m[1]]) {
      return resolveCanvasColor(global.ramulus.theme.tokens[m[1]], fallback);
    }
    return fallback || "#242a26";
  }

  function resolveThemeColors() {
    var theme = global.ramulus.theme || {};
    var t = theme.tokens || {};
    var isDark = theme.appearance === "dark";
    var glassOff = theme.glass === "off" || Boolean(theme.reducedTransparency);
    var raisedFallback = isDark ? "#2b332d" : "#ffffff";
    var textFallback = isDark ? "#e9eee9" : "#242a26";
    var secFallback = isDark ? "#aeb9b0" : "#646d66";
    var raised = resolveCanvasColor(t["--raised"], raisedFallback);
    return {
      text: resolveCanvasColor(t["--text"], textFallback),
      secondary: resolveCanvasColor(t["--secondary"], secFallback),
      hairline: resolveCanvasColor(t["--hairline"], isDark ? "rgba(255,255,255,0.10)" : "rgba(36,42,38,0.11)"),
      raised: raised,
      tooltipBg: glassOff ? raised : resolveCanvasColor(t["--glass-dialog"] || t["--raised"], hexToRgba(raised, 0.9)),
      border: glassOff
        ? resolveCanvasColor(t["--border"], isDark ? "rgba(255,255,255,0.14)" : "rgba(36,42,38,0.16)")
        : resolveCanvasColor(t["--glass-border"] || t["--border"], isDark ? "rgba(255,255,255,0.18)" : "rgba(36,42,38,0.16)"),
      accent: resolveCanvasColor(t["--brand-accent"], isDark ? "#a5d7bc" : "#2f6b55"),
      warn: resolveCanvasColor(t["--status-attention"], isDark ? "#e9b679" : "#8a5318"),
      font: t["--font-sans"] || "system-ui, sans-serif",
      reduced: Boolean(theme.reducedMotion),
      colors: Array.isArray(theme.chartColors) && theme.chartColors.length
        ? theme.chartColors
        : ["#2f6b55", "#355e8a", "#b06d2c", "#7458b8", "#277d82", "#b84d5e"],
    };
  }

  function drawRoundedPill(ctx, x, y, w, h, r) {
    var rad = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + rad, y);
    ctx.arcTo(x + w, y, x + w, y + h, rad);
    ctx.arcTo(x + w, y + h, x, y + h, rad);
    ctx.arcTo(x, y + h, x, y, rad);
    ctx.arcTo(x, y, x + w, y, rad);
    ctx.closePath();
  }

  // Built-in lightweight annotation plugin: threshold reference lines + crisp value labels.
  var ramulusAnnotationsPlugin = {
    id: "ramulusAnnotations",
    afterDatasetsDraw: function(chart, _args, pluginOpts) {
      if (!pluginOpts || typeof pluginOpts !== "object") return;
      var ctx = chart.ctx;
      var area = chart.chartArea;
      if (!ctx || !area) return;
      var tc = resolveThemeColors();

      // 1. Optional numeric value labels on bars / points
      if (pluginOpts.valueLabels) {
        var vl = typeof pluginOpts.valueLabels === "object" ? pluginOpts.valueLabels : {};
        var offset = typeof vl.offset === "number" ? vl.offset : 6;
        ctx.save();
        ctx.font = "600 11px " + tc.font;
        ctx.textAlign = "center";
        ctx.textBaseline = "bottom";
        ctx.fillStyle = tc.secondary;
        chart.data.datasets.forEach(function(ds, dsIdx) {
          var meta = chart.getDatasetMeta(dsIdx);
          if (!meta || meta.hidden || meta.type === "pie" || meta.type === "doughnut" || meta.type === "polarArea") return;
          (meta.data || []).forEach(function(pt, i) {
            var rawVal = ds.data && ds.data[i];
            if (rawVal == null) return;
            var fmt = typeof vl.formatter === "function" ? vl.formatter : typeof vl.format === "function" ? vl.format : null;
            var labelText = fmt ? String(fmt(rawVal, { datasetIndex: dsIdx, dataIndex: i, dataset: ds })) : String(rawVal);
            if (!labelText) return;
            var pos = pt.tooltipPosition ? pt.tooltipPosition() : { x: pt.x, y: pt.y };
            if (pos && isFinite(pos.x) && isFinite(pos.y)) {
              ctx.fillText(labelText, pos.x, Math.max(area.top + 12, pos.y - offset));
            }
          });
        });
        ctx.restore();
      }

      // 2. Optional dashed reference / threshold lines with capsule labels
      var lines = Array.isArray(pluginOpts.lines) ? pluginOpts.lines : [];
      if (lines.length === 0) return;
      lines.forEach(function(line) {
        if (!line || typeof line.value !== "number") return;
        var axis = line.axis === "x" ? "x" : "y";
        var scale = chart.scales && chart.scales[axis];
        if (!scale) return;
        var px = scale.getPixelForValue(line.value);
        if (!isFinite(px)) return;
        var lineColor = resolveCanvasColor(line.color, tc.warn);
        var dash = Array.isArray(line.dash) ? line.dash : [5, 4];

        ctx.save();
        ctx.strokeStyle = lineColor;
        ctx.lineWidth = typeof line.width === "number" && line.width > 0 ? line.width : 1.5;
        ctx.setLineDash(dash);
        ctx.beginPath();
        if (axis === "y") {
          if (px < area.top || px > area.bottom) { ctx.restore(); return; }
          ctx.moveTo(area.left, px);
          ctx.lineTo(area.right, px);
        } else {
          if (px < area.left || px > area.right) { ctx.restore(); return; }
          ctx.moveTo(px, area.top);
          ctx.lineTo(px, area.bottom);
        }
        ctx.stroke();
        ctx.setLineDash([]);

        if (line.label) {
          var text = String(line.label);
          ctx.font = "600 11px " + tc.font;
          var tw = ctx.measureText(text).width;
          var padX = 8;
          var boxW = tw + padX * 2;
          var boxH = 20;
          var bx = axis === "y" ? area.right - boxW - 4 : Math.min(Math.max(px - boxW / 2, area.left + 4), area.right - boxW - 4);
          var by = axis === "y" ? Math.max(area.top + 2, px - boxH - 4) : area.top + 4;
          drawRoundedPill(ctx, bx, by, boxW, boxH, 999);
          ctx.fillStyle = tc.tooltipBg;
          ctx.fill();
          ctx.strokeStyle = hexToRgba(lineColor, 0.55);
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = lineColor;
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(text, bx + boxW / 2, by + boxH / 2 + 0.5);
        }
        ctx.restore();
      });
    },
  };

  try { Chart.register(ramulusAnnotationsPlugin); } catch (_) {}

  function applyChartDefaults() {
    var tc = resolveThemeColors();
    Chart.defaults.color = tc.secondary;
    Chart.defaults.borderColor = tc.hairline;
    Chart.defaults.font.family = tc.font;
    Chart.defaults.font.size = 12;
    Chart.defaults.animation = tc.reduced ? false : { duration: 420, easing: "easeOutQuart" };
    Chart.defaults.responsive = true;
    Chart.defaults.maintainAspectRatio = false;
    if (Chart.defaults.elements) {
      if (Chart.defaults.elements.bar) {
        Chart.defaults.elements.bar.borderRadius = 8;
        Chart.defaults.elements.bar.borderSkipped = false;
      }
      if (Chart.defaults.elements.line) {
        Chart.defaults.elements.line.tension = 0.34;
        Chart.defaults.elements.line.borderWidth = 2.25;
      }
      if (Chart.defaults.elements.point) {
        Chart.defaults.elements.point.radius = 3;
        Chart.defaults.elements.point.hoverRadius = 5.5;
        Chart.defaults.elements.point.borderWidth = 2;
      }
      if (Chart.defaults.elements.arc) {
        Chart.defaults.elements.arc.borderColor = tc.raised;
        Chart.defaults.elements.arc.borderWidth = 2;
      }
    }
    if (Chart.defaults.plugins) {
      if (Chart.defaults.plugins.legend && Chart.defaults.plugins.legend.labels) {
        Chart.defaults.plugins.legend.labels.color = tc.secondary;
        Chart.defaults.plugins.legend.labels.usePointStyle = true;
        Chart.defaults.plugins.legend.labels.boxWidth = 8;
        Chart.defaults.plugins.legend.labels.boxHeight = 8;
        Chart.defaults.plugins.legend.labels.padding = 14;
      }
      if (Chart.defaults.plugins.tooltip) {
        Chart.defaults.plugins.tooltip.backgroundColor = tc.tooltipBg;
        Chart.defaults.plugins.tooltip.titleColor = tc.text;
        Chart.defaults.plugins.tooltip.bodyColor = tc.secondary;
        Chart.defaults.plugins.tooltip.borderColor = tc.border;
        Chart.defaults.plugins.tooltip.borderWidth = 1;
        Chart.defaults.plugins.tooltip.cornerRadius = 14;
        Chart.defaults.plugins.tooltip.padding = 10;
        Chart.defaults.plugins.tooltip.boxPadding = 5;
        Chart.defaults.plugins.tooltip.usePointStyle = true;
      }
    }
  }

  function applyDatasetColors(data, type) {
    var tc = resolveThemeColors();
    var isPieLike = type === "pie" || type === "doughnut" || type === "polarArea";
    var isLineLike = type === "line" || type === "radar";

    if (data && Array.isArray(data.datasets)) {
      data.datasets.forEach(function(ds, idx) {
        if (!ds) return;
        var base = tc.colors[idx % tc.colors.length];
        if (!ds.__rmAutoBg && !ds.backgroundColor) ds.__rmAutoBg = true;
        if (!ds.__rmAutoBorder && !ds.borderColor) ds.__rmAutoBorder = true;
        if (ds.__rmAutoBg) {
          if (isPieLike) {
            var count = Array.isArray(ds.data) ? ds.data.length : tc.colors.length;
            var arr = [];
            for (var i = 0; i < count; i++) arr.push(tc.colors[i % tc.colors.length]);
            ds.backgroundColor = arr;
          } else if (isLineLike) {
            ds.backgroundColor = hexToRgba(base, 0.18);
          } else {
            ds.backgroundColor = hexToRgba(base, 0.88);
          }
        }
        if (ds.__rmAutoBorder) {
          ds.borderColor = isPieLike ? tc.raised : base;
        }
      });
    }
  }

  function themeChartConfig(config) {
    var tc = resolveThemeColors();
    var type = (config && config.type) || "bar";
    var isPieLike = type === "pie" || type === "doughnut" || type === "polarArea";

    applyDatasetColors(config && config.data, type);

    config.options = config.options || {};
    config.options.plugins = config.options.plugins || {};
    config.options.plugins.tooltip = Object.assign(
      {
        backgroundColor: tc.tooltipBg,
        titleColor: tc.text,
        bodyColor: tc.secondary,
        borderColor: tc.border,
        borderWidth: 1,
        cornerRadius: 14,
        padding: 10,
      },
      config.options.plugins.tooltip || {},
    );
    if (!isPieLike && type !== "radar") {
      config.options.scales = config.options.scales || {};
      var axes = Object.keys(config.options.scales);
      if (axes.length === 0) {
        config.options.scales.x = {};
        config.options.scales.y = {};
        axes = ["x", "y"];
      }
      axes.forEach(function(axis) {
        var sc = config.options.scales[axis] || {};
        sc.ticks = Object.assign({ color: tc.secondary }, sc.ticks || {});
        sc.grid = Object.assign({ color: tc.hairline, drawBorder: false }, sc.grid || {});
        sc.border = Object.assign({ display: false }, sc.border || {});
        config.options.scales[axis] = sc;
      });
    }
    return config;
  }

  function refreshAllCharts() {
    applyChartDefaults();
    var tc = resolveThemeColors();
    for (var i = instances.length - 1; i >= 0; i--) {
      var chart = instances[i];
      if (!chart || !chart.ctx || !chart.canvas || !chart.canvas.isConnected) {
        instances.splice(i, 1);
        continue;
      }
      try {
        var chartType = (chart.config && chart.config.type) || "bar";
        applyDatasetColors(chart.data, chartType);
        if (chart.options && chart.options.plugins) {
          if (chart.options.plugins.tooltip) {
            chart.options.plugins.tooltip.backgroundColor = tc.tooltipBg;
            chart.options.plugins.tooltip.titleColor = tc.text;
            chart.options.plugins.tooltip.bodyColor = tc.secondary;
            chart.options.plugins.tooltip.borderColor = tc.border;
          }
          if (chart.options.plugins.legend && chart.options.plugins.legend.labels) {
            chart.options.plugins.legend.labels.color = tc.secondary;
          }
        }
        if (chart.options && chart.options.scales) {
          Object.keys(chart.options.scales).forEach(function(axis) {
            var sc = chart.options.scales[axis];
            if (!sc) return;
            if (sc.ticks) sc.ticks.color = tc.secondary;
            if (sc.grid) sc.grid.color = tc.hairline;
            if (sc.pointLabels) sc.pointLabels.color = tc.secondary;
            if (sc.angleLines) sc.angleLines.color = tc.hairline;
          });
        }
        // Clear Chart.js v4 DatasetController._sharedOptions before chart.update("none"):
        // Chart.js skips updateSharedOptions() in "none" mode and reuses stale _sharedOptions,
        // whereas clearing _sharedOptions lets getSharedOptions() materialize fresh palette colors
        // immediately without invoking color/string animation interpolators.
        if (Array.isArray(chart._metasets)) {
          chart._metasets.forEach(function(meta) {
            if (meta && meta.controller) meta.controller._sharedOptions = undefined;
          });
        }
        chart.update("none");
      } catch (_) {}
    }
  }

  applyChartDefaults();
  global.ramulus.onThemeChange(refreshAllCharts);

  global.ramulus.chart = function(canvasOrId, config) {
    applyChartDefaults();
    var el = typeof canvasOrId === "string" ? document.getElementById(canvasOrId) : canvasOrId;
    if (!el) throw new Error("ramulus.chart: canvas not found: " + canvasOrId);
    var themed = themeChartConfig(config || {});
    // Chart.js sets a missing height attribute while acquiring the canvas context.
    var canvas = el.canvas || el;
    if (canvas.getAttribute) chartHeightHints.set(canvas, Number(canvas.getAttribute("height")) || 240);
    var chart = new Chart(el, themed);
    instances.push(chart);
    return chart;
  };
})(window);
`;

/** Ramulus-native D3 helper exposing responsive themed SVG mount & active 6-hue palette accessors. */
const RAMULUS_D3_ADAPTER_JS = `
(function(global){
  if (!global.d3 || !global.ramulus) return;
  global.ramulus.d3 = {
    colors: function() {
      var theme = global.ramulus.theme || {};
      return Array.isArray(theme.chartColors) && theme.chartColors.length
        ? theme.chartColors.slice()
        : ["#2f6b55", "#355e8a", "#b06d2c", "#7458b8", "#277d82", "#b84d5e"];
    },
    svg: function(containerOrId, opts) {
      var el = typeof containerOrId === "string" ? document.getElementById(containerOrId) : containerOrId;
      if (!el) throw new Error("ramulus.d3.svg: container not found: " + containerOrId);
      var o = opts || {};
      var width = typeof o.width === "number" ? o.width : Math.max(320, Math.round(el.clientWidth || 640));
      var height = typeof o.height === "number" ? o.height : 320;
      var m = Object.assign({ top: 18, right: 20, bottom: 28, left: 40 }, o.margin || {});
      el.innerHTML = "";
      var svg = global.d3.select(el)
        .append("svg")
        .attr("viewBox", "0 0 " + width + " " + height)
        .attr("width", "100%")
        .style("display", "block")
        .style("max-width", "100%")
        .style("height", "auto")
        .style("font-family", "var(--font-sans)");
      var g = svg.append("g").attr("transform", "translate(" + m.left + "," + m.top + ")");
      return {
        svg: svg,
        g: g,
        width: width,
        height: height,
        innerWidth: Math.max(1, width - m.left - m.right),
        innerHeight: Math.max(1, height - m.top - m.bottom),
        margin: m,
        colors: global.ramulus.d3.colors(),
      };
    },
  };
})(window);
`;

/** Ramulus-native KaTeX adapter using 100% offline CSP-safe MathML rendering (zero external fonts). */
const RAMULUS_KATEX_ADAPTER_JS = `
(function(global){
  if (!global.katex || !global.ramulus) return;
  function renderMathHtml(tex, opts) {
    var o = opts || {};
    return global.katex.renderToString(String(tex || ""), {
      displayMode: Boolean(o.displayMode),
      output: "mathml",
      throwOnError: false,
      strict: "ignore",
      trust: false,
    });
  }
  function mountMath(elOrId, tex, opts) {
    var el = typeof elOrId === "string" ? document.getElementById(elOrId) : elOrId;
    if (!el) throw new Error("ramulus.math: target not found: " + elOrId);
    var display = Boolean(opts && opts.displayMode);
    el.classList.add(display ? "rm-math-block" : "rm-math");
    el.innerHTML = renderMathHtml(tex, opts);
    return el;
  }
  function hydrateMath(root) {
    var scope = root || document;
    var inlineNodes = scope.querySelectorAll ? scope.querySelectorAll("[data-rm-math]") : [];
    for (var i = 0; i < inlineNodes.length; i++) {
      var n = inlineNodes[i];
      if (n.getAttribute("data-rm-math-done")) continue;
      n.setAttribute("data-rm-math-done", "1");
      mountMath(n, n.getAttribute("data-rm-math") || n.textContent || "", { displayMode: false });
    }
    var blockNodes = scope.querySelectorAll ? scope.querySelectorAll("[data-rm-math-block]") : [];
    for (var j = 0; j < blockNodes.length; j++) {
      var b = blockNodes[j];
      if (b.getAttribute("data-rm-math-done")) continue;
      b.setAttribute("data-rm-math-done", "1");
      mountMath(b, b.getAttribute("data-rm-math-block") || b.textContent || "", { displayMode: true });
    }
  }
  global.ramulus.mathToHtml = renderMathHtml;
  global.ramulus.math = mountMath;
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", function() { hydrateMath(document); }, { once: true });
  } else {
    hydrateMath(document);
  }
})(window);
`;

/** Ramulus-native Marked adapter with strict safe HTML sanitization and `.rm-md` prose styling. */
const RAMULUS_MARKED_ADAPTER_JS = `
(function(global){
  if (!global.marked || !global.ramulus) return;
  var BLOCKED_TAGS = { SCRIPT: 1, IFRAME: 1, OBJECT: 1, EMBED: 1, STYLE: 1, LINK: 1, META: 1, BASE: 1, FORM: 1 };
  function sanitizeRenderedHtml(rawHtml) {
    var tpl = document.createElement("template");
    tpl.innerHTML = rawHtml;
    var walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_ELEMENT);
    var toRemove = [];
    var node;
    while ((node = walker.nextNode())) {
      if (BLOCKED_TAGS[node.tagName]) {
        toRemove.push(node);
        continue;
      }
      var attrs = node.attributes;
      for (var i = attrs.length - 1; i >= 0; i--) {
        var a = attrs[i];
        var name = a.name.toLowerCase();
        var val = (a.value || "").trim().toLowerCase();
        if (name.indexOf("on") === 0 || name === "srcdoc") {
          node.removeAttribute(a.name);
        } else if ((name === "href" || name === "src" || name === "xlink:href") && (val.indexOf("javascript:") === 0 || val.indexOf("vbscript:") === 0 || val.indexOf("data:text/html") === 0)) {
          node.removeAttribute(a.name);
        }
      }
    }
    for (var k = 0; k < toRemove.length; k++) {
      if (toRemove[k].parentNode) toRemove[k].parentNode.removeChild(toRemove[k]);
    }
    return tpl.innerHTML;
  }
  function parseMd(md) {
    var api = global.marked;
    var html = typeof api.parse === "function" ? api.parse(String(md || ""), { gfm: true, breaks: true }) : String(md || "");
    return sanitizeRenderedHtml(html);
  }
  function mountMd(elOrId, md) {
    var el = typeof elOrId === "string" ? document.getElementById(elOrId) : elOrId;
    if (!el) throw new Error("ramulus.markdown: target not found: " + elOrId);
    el.classList.add("rm-md");
    el.innerHTML = parseMd(md);
    return el;
  }
  global.ramulus.markdownToHtml = parseMd;
  global.ramulus.markdown = mountMd;
})(window);
`;

/** Ramulus-native Three.js helper: transparent DPI-capped WebGL stage with reduced-motion & resize handling. */
const RAMULUS_THREE_ADAPTER_JS = `
(function(global){
  if (!global.THREE || !global.ramulus) return;
  global.ramulus.three = {
    createScene: function(containerOrId, opts) {
      var THREE = global.THREE;
      var el = typeof containerOrId === "string" ? document.getElementById(containerOrId) : containerOrId;
      if (!el) throw new Error("ramulus.three.createScene: container not found: " + containerOrId);
      var o = opts || {};
      var w = Math.max(160, Math.round(el.clientWidth || 520));
      var h = Math.max(160, Math.round(o.height || el.clientHeight || 300));
      var scene = new THREE.Scene();
      var camera = new THREE.PerspectiveCamera(o.fov || 42, w / h, 0.1, 1000);
      var camPos = Array.isArray(o.cameraPos) && o.cameraPos.length === 3 ? o.cameraPos : [0, 0.35, 3.6];
      var initX = Number(camPos[0]) || 0;
      var initY = Number(camPos[1]) || 0;
      var initZ = Number(camPos[2]) || 3.6;
      var targetVec = Array.isArray(o.target) && o.target.length === 3
        ? new THREE.Vector3(Number(o.target[0]) || 0, Number(o.target[1]) || 0, Number(o.target[2]) || 0)
        : new THREE.Vector3(0, 0, 0);
      var dx0 = initX - targetVec.x, dy0 = initY - targetVec.y, dz0 = initZ - targetVec.z;
      var initRadius = Math.max(0.5, Math.sqrt(dx0 * dx0 + dy0 * dy0 + dz0 * dz0));
      var initTheta = Math.atan2(dx0, dz0);
      var initPhi = Math.acos(Math.min(1, Math.max(-1, dy0 / initRadius)));
      var orb = { theta: initTheta, phi: initPhi, radius: initRadius };

      function applyCameraOrbit() {
        var sinPhi = Math.sin(orb.phi);
        camera.position.set(
          targetVec.x + orb.radius * sinPhi * Math.sin(orb.theta),
          targetVec.y + orb.radius * Math.cos(orb.phi),
          targetVec.z + orb.radius * sinPhi * Math.cos(orb.theta),
        );
        camera.lookAt(targetVec);
      }
      applyCameraOrbit();

      var renderer = new THREE.WebGLRenderer({ alpha: o.alpha !== false, antialias: true, powerPreference: "high-performance" });
      renderer.setPixelRatio(Math.min(global.devicePixelRatio || 1, 2));
      renderer.setSize(w, h, false);
      renderer.domElement.style.display = "block";
      renderer.domElement.style.width = "100%";
      renderer.domElement.style.height = h + "px";
      el.innerHTML = "";
      el.appendChild(renderer.domElement);

      var ambient = new THREE.AmbientLight(0xffffff, 0.72);
      var keyLight = new THREE.DirectionalLight(0xffffff, 1.1);
      keyLight.position.set(4, 6, 5);
      var rimLight = new THREE.DirectionalLight(0xa5d7bc, 0.5);
      rimLight.position.set(-4, -2, -3);
      scene.add(ambient, keyLight, rimLight);

      // Lightweight zero-dependency drag orbit controller (enabled by default; wheel zoom opt-in so thread scroll is never hijacked)
      var dragging = false;
      var activePointerId = -1;
      var lastPx = 0, lastPy = 0;
      var orbitEnabled = o.orbit !== false;
      var zoomEnabled = o.zoom === true;
      var domEl = renderer.domElement;
      if (orbitEnabled) {
        domEl.style.cursor = "grab";
        domEl.style.touchAction = "pan-y";
      }
      function onPointerDown(ev) {
        if (!orbitEnabled || (ev.button !== undefined && ev.button !== 0)) return;
        dragging = true;
        activePointerId = ev.pointerId;
        lastPx = ev.clientX;
        lastPy = ev.clientY;
        domEl.style.cursor = "grabbing";
        try { if (domEl.setPointerCapture) domEl.setPointerCapture(ev.pointerId); } catch (_) {}
      }
      function onPointerMove(ev) {
        if (!dragging || ev.pointerId !== activePointerId) return;
        var dx = ev.clientX - lastPx;
        var dy = ev.clientY - lastPy;
        lastPx = ev.clientX;
        lastPy = ev.clientY;
        orb.theta -= dx * 0.009;
        orb.phi = Math.min(Math.PI - 0.14, Math.max(0.14, orb.phi - dy * 0.008));
        applyCameraOrbit();
        renderer.render(scene, camera);
      }
      function onPointerUp(ev) {
        if (!dragging || ev.pointerId !== activePointerId) return;
        dragging = false;
        activePointerId = -1;
        domEl.style.cursor = orbitEnabled ? "grab" : "";
        try { if (domEl.releasePointerCapture) domEl.releasePointerCapture(ev.pointerId); } catch (_) {}
      }
      function onWheel(ev) {
        if (!zoomEnabled && !ev.ctrlKey && !ev.metaKey) return;
        ev.preventDefault();
        var factor = ev.deltaY > 0 ? 1.08 : 0.92;
        orb.radius = Math.min(14, Math.max(1.4, orb.radius * factor));
        applyCameraOrbit();
        renderer.render(scene, camera);
      }
      if (orbitEnabled) {
        domEl.addEventListener("pointerdown", onPointerDown);
        domEl.addEventListener("pointermove", onPointerMove);
        domEl.addEventListener("pointerup", onPointerUp);
        domEl.addEventListener("pointercancel", onPointerUp);
        domEl.addEventListener("wheel", onWheel, { passive: false });
      }
      function resetCamera() {
        orb.theta = initTheta;
        orb.phi = initPhi;
        orb.radius = initRadius;
        applyCameraOrbit();
        renderer.render(scene, camera);
      }

      var ro = null;
      if (typeof ResizeObserver !== "undefined") {
        ro = new ResizeObserver(function() {
          var nw = Math.max(160, Math.round(el.clientWidth || w));
          camera.aspect = nw / h;
          camera.updateProjectionMatrix();
          renderer.setSize(nw, h, false);
          renderer.render(scene, camera);
        });
        ro.observe(el);
      }

      var rafId = 0;
      var disposed = false;
      var loopFrame = null;
      var pausedAt = null;
      var start = 0;
      function syncMotion() {
        if (disposed || !loopFrame) return;
        if (document.documentElement.hasAttribute("data-rm-motion-hidden")) {
          if (pausedAt === null) pausedAt = performance.now();
          if (rafId) cancelAnimationFrame(rafId);
          rafId = 0;
        } else if (pausedAt !== null) {
          start += performance.now() - pausedAt;
          pausedAt = null;
          rafId = requestAnimationFrame(loopFrame);
        }
      }
      global.addEventListener("ramulus:motionchange", syncMotion);
      function animate(stepFn) {
        if (disposed) return;
        if (rafId) cancelAnimationFrame(rafId);
        rafId = 0;
        pausedAt = null;
        var reduced = Boolean(global.ramulus.theme && global.ramulus.theme.reducedMotion);
        start = performance.now();
        function frame(now) {
          rafId = 0;
          if (disposed || pausedAt !== null) return;
          var dt = Math.max(0, now - start) / 1000;
          if (typeof stepFn === "function") stepFn(dt, { dragging: dragging });
          renderer.render(scene, camera);
          if (!disposed && loopFrame === frame && pausedAt === null) rafId = requestAnimationFrame(frame);
        }
        loopFrame = reduced ? null : frame;
        syncMotion();
        if (pausedAt === null) frame(start);
      }
      function dispose() {
        disposed = true;
        global.removeEventListener("ramulus:motionchange", syncMotion);
        loopFrame = null;
        if (rafId) cancelAnimationFrame(rafId);
        if (ro) ro.disconnect();
        if (orbitEnabled) {
          domEl.removeEventListener("pointerdown", onPointerDown);
          domEl.removeEventListener("pointermove", onPointerMove);
          domEl.removeEventListener("pointerup", onPointerUp);
          domEl.removeEventListener("pointercancel", onPointerUp);
          domEl.removeEventListener("wheel", onWheel);
        }
        renderer.dispose();
      }
      var reducedMotion = Boolean(global.ramulus.theme && global.ramulus.theme.reducedMotion);
      global.addEventListener("unload", dispose, { once: true });
      return {
        THREE: THREE,
        scene: scene,
        camera: camera,
        renderer: renderer,
        container: el,
        reducedMotion: reducedMotion,
        isDragging: function() { return dragging; },
        resetCamera: resetCamera,
        animate: animate,
        loop: animate,
        dispose: dispose,
      };
    },
  };
})(window);
`;

/** Assembles Three.js 0.187.0 ESM `three.core.js` + `three.module.js` into a strict offline IIFE exposing `window.THREE`. */
function assembleThreeIife(coreSrc: string, modSrc: string): string {
  const coreExportIdx = coreSrc.lastIndexOf("export {");
  const modExportIdx = modSrc.lastIndexOf("export {");
  const modImportMatch = /import\s*\{([\s\S]*?)\}\s*from\s*["']\.\/three\.core\.js["']\s*;/.exec(modSrc);
  const modReexportMatch = /export\s*\{[\s\S]*?\}\s*from\s*["']\.\/three\.core\.js["']\s*;/.exec(modSrc);
  if (coreExportIdx < 0 || modExportIdx < 0 || !modImportMatch?.[1]) {
    throw new Error("Unsupported Three.js ESM module layout");
  }
  const coreBody = coreSrc.slice(0, coreExportIdx);
  const coreExportMatch = /export\s*\{([\s\S]*?)\}/.exec(coreSrc.slice(coreExportIdx));
  const modExportMatch = /export\s*\{([\s\S]*?)\}/.exec(modSrc.slice(modExportIdx));
  if (!coreExportMatch?.[1] || !modExportMatch?.[1]) {
    throw new Error("Failed to extract Three.js export lists");
  }
  const coreExportList = coreExportMatch[1].replace(/\b(\w+)\s+as\s+(\w+)\b/g, "$2: $1");
  const modImportNames = modImportMatch[1].replace(/\b(\w+)\s+as\s+(\w+)\b/g, "$1: $2");
  const modBodyStart = Math.max(
    modImportMatch.index + modImportMatch[0].length,
    modReexportMatch ? modReexportMatch.index + modReexportMatch[0].length : 0,
  );
  const modBody = modSrc.slice(modBodyStart, modExportIdx);
  const modExportList = modExportMatch[1].replace(/\b(\w+)\s+as\s+(\w+)\b/g, "$2: $1");
  return `(function(global){
  var __core = (function(){
    ${coreBody}
    return { ${coreExportList} };
  })();
  var __mod = (function(__c){
    var { ${modImportNames} } = __c;
    ${modBody}
    return Object.assign({}, __c, { ${modExportList} });
  })(__core);
  global.THREE = __mod;
})(window);`;
}

async function loadChartJsBundle(): Promise<string> {
  if (!chartBundlePromise) {
    chartBundlePromise = import("../../../node_modules/chart.js/dist/chart.umd.min.js?raw")
      .then((mod) => `${mod.default}\n${RAMULUS_CHART_ADAPTER_JS}`)
      .catch((err) => {
        chartBundlePromise = null;
        throw err;
      });
  }
  return chartBundlePromise;
}

async function loadD3Bundle(): Promise<string> {
  if (!d3BundlePromise) {
    d3BundlePromise = import("../../../node_modules/d3/dist/d3.min.js?raw")
      .then((mod) => `${mod.default}\n${RAMULUS_D3_ADAPTER_JS}`)
      .catch((err) => {
        d3BundlePromise = null;
        throw err;
      });
  }
  return d3BundlePromise;
}

async function loadKatexBundle(): Promise<string> {
  if (!katexBundlePromise) {
    katexBundlePromise = import("../../../node_modules/katex/dist/katex.min.js?raw")
      .then((mod) => `${mod.default}\n${RAMULUS_KATEX_ADAPTER_JS}`)
      .catch((err) => {
        katexBundlePromise = null;
        throw err;
      });
  }
  return katexBundlePromise;
}

async function loadMarkedBundle(): Promise<string> {
  if (!markedBundlePromise) {
    markedBundlePromise = import("../../../node_modules/marked/lib/marked.umd.js?raw")
      .then((mod) => `${mod.default}\n${RAMULUS_MARKED_ADAPTER_JS}`)
      .catch((err) => {
        markedBundlePromise = null;
        throw err;
      });
  }
  return markedBundlePromise;
}

async function loadThreeBundle(): Promise<string> {
  if (!threeBundlePromise) {
    threeBundlePromise = Promise.all([
      import("../../../node_modules/three/build/three.core.js?raw"),
      import("../../../node_modules/three/build/three.module.js?raw"),
    ])
      .then(
        ([coreMod, mainMod]) => `${assembleThreeIife(coreMod.default, mainMod.default)}\n${RAMULUS_THREE_ADAPTER_JS}`,
      )
      .catch((err) => {
        threeBundlePromise = null;
        throw err;
      });
  }
  return threeBundlePromise;
}

/**
 * Loads all offline libraries declared by a GenUI surface in parallel, returning an inline script map.
 * Any undeclared library costs 0 bytes and 0 ms.
 */
export async function loadOfflineGenuiLibs(libs: readonly GenuiLib[]): Promise<Partial<Record<GenuiLib, string>>> {
  const unique = [...new Set(libs)];
  if (unique.length === 0) return {};
  const entries = await Promise.all(
    unique.map(async (lib): Promise<[GenuiLib, string]> => {
      switch (lib) {
        case "chart":
          return ["chart", await loadChartJsBundle()];
        case "d3":
          return ["d3", await loadD3Bundle()];
        case "katex":
          return ["katex", await loadKatexBundle()];
        case "marked":
          return ["marked", await loadMarkedBundle()];
        case "react":
          return ["react", MICRO_REACT_RUNTIME_JS];
        case "three":
          return ["three", await loadThreeBundle()];
      }
    }),
  );
  return Object.fromEntries(entries) as Partial<Record<GenuiLib, string>>;
}

// Parametric art shared by the editor and the Host's single-frame compositor.
// Each band fills the area below a cubic curve (or a sampled ridgeline).
// Positions use a 1000 × 1000 unit square, stretched to the output aspect.
type Palette = readonly [string, string, string, string, string];
type Ramp = {
  from: [number, number];
  to: [number, number];
  stops: string[];
};
type Band = { profile: number[]; paint: Ramp };
type Art = { sky: Ramp; bands: Band[]; transpose?: boolean };
const ramp = (x: number, y: number, endX: number, endY: number, ...stops: string[]): Ramp => ({
  from: [x, y],
  to: [endX, endY],
  stops,
});
const band = (profile: number[], paint: Ramp): Band => ({ profile, paint });

export const artPalettes = {
  lagoon: ["#3997e8", "#c3f7fa", "#40b5f4", "#1940b0", "#061954"],
  indigo: ["#111940", "#6057eb", "#3a3fcc", "#172067", "#080e2c"],
  nectar: ["#ff9668", "#ffe8b4", "#ff6450", "#da194d", "#741044"],
  citron: ["#fbec9e", "#d2f6c7", "#84c869", "#198c83", "#044966"],
  cascade: ["#2f55c0", "#1fbddc", "#44e7ce", "#238eb3", "#172071"],
  sorbet: ["#a2feed", "#ffffa7", "#ffc15e", "#ff686e", "#0a8b71"],
  azalea: ["#fe92a6", "#ffeaa8", "#8eebba", "#32c6c0", "#01334e"],
  lime: ["#15a3ba", "#cbffc5", "#46f8d7", "#009c9b", "#0b426f"],
  peony: ["#7065d3", "#fea7a3", "#ff6583", "#ffbd57", "#ef284d"],
  blossom: ["#9038c1", "#b4fddd", "#47ebba", "#fe9084", "#085884"],
  iris: ["#7197e8", "#b8fbff", "#8befe8", "#26b6f5", "#9944b4"],
  ember: ["#ff9f77", "#ffe4b9", "#ff9b3a", "#ea3422", "#a30b3d"],
  persimmon: ["#ffc675", "#ffd897", "#f96335", "#c51f34", "#5c0e35"],
  tangerine: ["#f45326", "#ffb438", "#fd8d31", "#f8292b", "#be1244"],
  crimson: ["#fa2743", "#ff9045", "#ff572b", "#dd0d32", "#80062e"],
  peach: ["#f59493", "#ffe3c4", "#ff975c", "#d52729", "#8d1754"],
  marigold: ["#ff7932", "#ffe789", "#ffb358", "#fa4d28", "#750932"],
  alpenglow: ["#6055b4", "#ffa198", "#c0649f", "#663489", "#211e57"],
  solstice: ["#ffae6c", "#fff2c5", "#f57841", "#b13b49", "#641a37"],
  sierra: ["#578f84", "#ffefb3", "#81a974", "#23696a", "#082e45"],
  fjord: ["#738fc8", "#cce6f9", "#5286b0", "#22468a", "#121c49"],
  summit: ["#191735", "#7777be", "#494983", "#282555", "#0b0d22"],
  dawn: ["#d69ba1", "#ffdeb8", "#c58777", "#8f4952", "#432439"],
  satin: ["#ffdab1", "#eb826f", "#ab4985", "#723a84", "#45265f"],
  aurora: ["#01383c", "#a6ffd4", "#5bdbb4", "#126b89", "#0b2344"],
  pulse: ["#7d289f", "#ff8e81", "#f8397e", "#86189b", "#3c0c64"],
  river: ["#222d64", "#a2ddff", "#4bb1f8", "#2850c6", "#101355"],
  prism: ["#ffaeb4", "#ffedbb", "#ff8956", "#a34ab1", "#3c26a0"],
} as const satisfies Record<string, Palette>;

export type ArtName = keyof typeof artPalettes;

function flow([sky, light, surf, sea, deep]: Palette, steep: boolean): Art {
  return {
    sky: ramp(130, -60, 650, 620, sky, light, surf),
    bands: [
      band([510, 130, 810, 240], ramp(150, 300, 940, 540, light, surf, sky, light)),
      band([515, 135, 817, 245], ramp(130, 390, 970, 160, surf, sky, light)),
      band([490, 910, 40, 320], ramp(80, 620, 850, 190, light, sky, sea, light)),
      band([498, 919, 47, 328], ramp(150, 220, 520, 720, light, surf, sea)),
      band([860, 210, 1030, 354], ramp(0, 530, 990, 390, sea, light, surf, light)),
      band([878, 229, 1050, 367], ramp(130, 420, 530, 990, sea, sky, surf, sea)),
      band([941, 970, 290, 609], ramp(0, 760, 800, 720, deep, sea, surf, light)),
      band([943, 980, 301, 615], ramp(90, 490, 230, 1050, surf, sea, deep)),
      band([1140, 608, 1170, 699], ramp(130, 1090, 1030, 731, sea, deep, sea, light)),
    ],
    transpose: steep,
  };
}

// Split each ridge recursively with seeded offsets. The same vertices define
// the CSS thumbnail, the full-size preview and each export scanline.
function ridge(anchors: number[], seed: number, roughness: number) {
  let points = anchors;
  for (let k = 0; k < 4; k++) {
    const next = [points[0] ?? 0];
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1] ?? 0,
        b = points[i] ?? 0;
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      next.push(Math.round((a + b) / 2 + roughness * (seed / 2147483648 - 1)), b);
    }
    roughness *= 0.53;
    points = next;
  }
  return points;
}
function peaks([sky, light, far, near, deep]: Palette, seed: number): Art {
  const rough = seed % 2 === 0 ? 33 : 17;
  return {
    sky: ramp(520, -30, 460, 612, sky, sky, light, light),
    bands: [
      band(ridge([476, 395, 451, 375, 444, 515, 361, 473, 420], seed, rough), ramp(0, 349, 0, 690, far, light)),
      band(
        ridge([319, 434, 514, 467, 556, 612, 527, 516, 552], seed + 2, rough),
        ramp(80, 350, 260, 779, near, far, light),
      ),
      band(
        ridge([713, 623, 683, 624, 515, 565, 481, 363, 320], seed + 4, rough),
        ramp(1000, 330, 790, 778, near, far, light),
      ),
      band(
        ridge([449, 537, 600, 669, 615, 697, 740, 759, 855], seed + 3, rough),
        ramp(0, 490, 562, 851, deep, near, far),
      ),
      band(
        ridge([962, 891, 856, 797, 759, 614, 532, 619, 516], seed + 7, rough),
        ramp(1000, 554, 606, 971, deep, near, far),
      ),
      band(
        ridge([746, 738, 795, 875, 842, 891, 822, 760, 681], seed + 8, rough * 0.52),
        ramp(0, 860, 983, 790, deep, near, deep),
      ),
    ],
  };
}
function silk([sky, light, glint, shade, deep]: Palette, transpose: boolean): Art {
  const bands: Band[] = [];
  for (const [i, base] of [30, 308, 590, 860].entries()) {
    const dir = i % 2 ? 1 : -1;
    const curve = [base + 211, base - 421 * dir, base + 464 * dir, base - 244];
    bands.push(
      band(curve, ramp(0, base, 1000, base, glint, light, glint, shade, light)),
      band(
        curve.map((x) => x + 4),
        ramp(374, base - 182, 661, base + 309, deep, shade, glint, sky, light),
      ),
      band(
        curve.map((x, j) => x + ([72, 124, -98, 40][j] ?? 0)),
        ramp(600, base - 143, 784, base + 130, light, glint, shade, deep),
      ),
    );
  }
  return { sky: ramp(20, 410, 675, 145, shade, sky, light), bands, transpose };
}
// The warm and spring collections use asymmetric sweeps, with a second
// narrow color band above the foreground for reflected light.
function sweep([sky, light, glint, shade, deep]: Palette, variant: number): Art {
  const at = variant % 3,
    turn = variant > 2;
  const crest = at === 0 ? [167, 512, 299, 812] : at === 1 ? [755, 792, 203, 363] : [254, 347, 893, 623];
  const ribbon = at === 0 ? [318, 342, 747, 892] : at === 1 ? [886, 545, 337, 691] : [730, 474, 919, 946];
  const hill = at === 0 ? [481, 652, 672, 1180] : at === 1 ? [637, 691, 911, 764] : [933, 794, 820, 627];
  return {
    sky: ramp(315, -50, 463, 637, sky, light, glint),
    bands: [
      band(crest, ramp(56, 177, 901, 649, light, glint, light)),
      band(
        crest.map((v) => v + 3),
        ramp(62, 629, 902, 151, shade, glint, light),
      ),
      band(ribbon, ramp(789, 232, 601, 859, light, glint, shade)),
      band(hill, ramp(378, 350, 126, 973, glint, shade, deep)),
    ],
    transpose: turn,
  };
}
function build(name: ArtName) {
  const p = artPalettes[name];
  switch (name) {
    case "lagoon":
    case "nectar":
    case "citron":
    case "indigo":
    case "cascade":
      return flow(p, name === "cascade" || name === "nectar");
    case "sorbet":
    case "ember":
      return sweep(p, 0);
    case "azalea":
    case "persimmon":
      return sweep(p, 1);
    case "lime":
    case "tangerine":
      return sweep(p, 2);
    case "peony":
    case "crimson":
      return sweep(p, 3);
    case "blossom":
    case "peach":
      return sweep(p, 4);
    case "iris":
    case "marigold":
      return sweep(p, 5);
    case "alpenglow":
    case "solstice":
    case "sierra":
    case "fjord":
    case "summit":
    case "dawn":
      return peaks(p, { alpenglow: 6, solstice: 7, sierra: 8, fjord: 9, summit: 10, dawn: 11 }[name]);
    default:
      return silk(p, name === "satin" || name === "pulse");
  }
}

const cssCache = new Map<ArtName, string>();
export function isStudioArt(name: string): name is ArtName {
  return Object.hasOwn(artPalettes, name);
}
export function artPreview(name: ArtName) {
  const cached = cssCache.get(name);
  if (cached) return cached;
  const { sky, bands, transpose } = build(name);
  const paint = [sky, ...bands.map((b) => b.paint)]
    .map(
      ({ from: [x, y], to: [endX, endY], stops }, i) =>
        `<linearGradient id="g${i}" gradientUnits="userSpaceOnUse" x1="${x}" y1="${y}" x2="${endX}" y2="${endY}">${stops.map((color, k) => `<stop offset="${k / (stops.length - 1)}" stop-color="${color}"/>`).join("")}</linearGradient>`,
    )
    .join("");
  const paths = bands
    .map(({ profile: p }, i) => {
      const edge =
        p.length === 4
          ? `M0,${p[0]}C333.333,${p[1]} 666.667,${p[2]} 1000,${p[3]}`
          : `M${p.map((v, j) => `${((j * 1000) / (p.length - 1)).toFixed(2)},${v}`).join(" ")}`;
      return `<path fill="url(#g${i + 1})" d="${edge}V1500H0Z"/>`;
    })
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000" preserveAspectRatio="none"><defs>${paint}</defs><g transform="${transpose ? "matrix(0 1 1 0 0 0)" : "matrix(1 0 0 1 0 0)"}"><rect width="1000" height="1000" fill="url(#g0)"/>${paths}</g></svg>`;
  const css = `url("data:image/svg+xml,${encodeURIComponent(svg)}") center/100% 100% no-repeat, linear-gradient(${artPalettes[name][0]},${artPalettes[name][4]})`;
  cssCache.set(name, css);
  return css;
}

function sampleProfile(p: number[], u: number) {
  if (p.length === 4) {
    const q = 1 - u;
    return (
      (p[0] ?? 0) * q * q * q + 3 * (p[1] ?? 0) * u * q * q + 3 * (p[2] ?? 0) * u * u * q + (p[3] ?? 0) * u * u * u
    );
  }
  const j = u * (p.length - 1),
    i = Math.floor(j),
    a = p[i] ?? 0;
  return a + ((p[i + 1] ?? a) - a) * (j - i);
}

// Gradients are sampled along the same vectors as the SVG, in sRGB.
// Cache the ramps and profiles only for the lifetime of this screen frame.
function paintTable({ from: [x, y], to: [endX, endY], stops }: Ramp) {
  const dx = endX - x,
    dy = endY - y,
    len = dx * dx + dy * dy;
  const colors = stops.map((color) => Number.parseInt(color.slice(1), 16));
  const lut = Uint32Array.from({ length: 2049 }, (_, i) => {
    const t = (i / 2048) * (colors.length - 1),
      stop = Math.floor(t);
    const a = colors[stop] ?? 0,
      b = colors[stop + 1] ?? a;
    const channel = (shift: number) =>
      Math.round(((a >> shift) & 255) * (stop + 1 - t) + ((b >> shift) & 255) * (t - stop));
    return (channel(16) << 16) | (channel(8) << 8) | channel(0);
  });
  return (u: number, v: number) =>
    lut[Math.max(0, Math.min(2048, Math.round((((1000 * u - x) * dx + (1000 * v - y) * dy) * 2048) / len)))] ?? 0;
}
export function studioArtSampler(name: ArtName, w: number, h: number) {
  const { sky, bands, transpose } = build(name);
  const width = transpose ? h : w,
    height = transpose ? w : h;
  const masks = bands.reverse().map(({ profile, paint }) => {
    const edge = Float32Array.from(
      { length: width },
      (_, i) => (sampleProfile(profile, (i + 0.5) / width) * height) / 1000,
    );
    // Project a one-pixel feather onto each slope. Only boundary pixels
    // blend with the next band, avoiding full-screen supersampling.
    const feather = Float32Array.from(edge, (y, i) => Math.hypot(1, ((edge[i + 1] ?? y) - (edge[i - 1] ?? y)) / 2));
    return { color: paintTable(paint), edge, feather };
  });
  const base = paintTable(sky);
  function sample(x: number, y: number, start: number): number {
    const u = (x + 0.5) / width,
      v = (y + 0.5) / height;
    for (let i = start; i < masks.length; i++) {
      const layer = masks[i];
      if (!layer) break;
      const delta = y + 0.5 - (layer.edge[x] ?? 0),
        half = (layer.feather[x] ?? 1) * 0.5;
      if (delta <= -half) continue;
      const front = layer.color(u, v);
      if (delta >= half) return front;
      const back = sample(x, y, i + 1),
        a = 0.5 + (0.5 * delta) / half;
      const channel = (shift: number) => Math.round(((front >> shift) & 255) * a + ((back >> shift) & 255) * (1 - a));
      return (channel(16) << 16) | (channel(8) << 8) | channel(0);
    }
    return base(u, v);
  }
  return (x: number, y: number) => (transpose ? sample(y, x, 0) : sample(x, y, 0));
}

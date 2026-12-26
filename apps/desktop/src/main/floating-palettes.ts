import { type CapsuleMaterial, type CapsuleTheme, DEFAULT_WINDOW_GLASS } from "../shared/floating-theme.ts";

export type { CapsuleMaterial, CapsuleTheme } from "../shared/floating-theme.ts";
export function capsuleMaterial(theme: CapsuleTheme, dark: boolean, reduced: boolean): CapsuleMaterial {
  const level = (dark ? theme.darkGlass : theme.glass) ?? DEFAULT_WINDOW_GLASS;
  return {
    theme: (dark ? theme.darkTheme : undefined) ?? theme.theme ?? "neutral",
    glass: reduced ? 0 : Math.min(100, Math.max(0, Number.isFinite(level) ? level : DEFAULT_WINDOW_GLASS)),
    custom: (dark ? theme.customPalette?.dark : theme.customPalette?.light) ?? null,
  };
}

// Keep the floating windows on the same six light/dark palettes as the Workbench.
export const FLOATING_PALETTES = `
  :root {
    /* Default neutral light palette (synced live with Workbench palettes.css) */
    --p-surface: #ffffff;
    --p-raised: #ffffff;
    --p-inset: #eceef2;
    --p-text: #18191d;
    --p-secondary: #5e626c;
    --p-muted: #6d727d;
    --p-border: #e2e5ea;
    --p-selection: #ebedf2;
    --p-accent: #2e3138;
    --p-button: #1b1d22;
    --p-button-text: #ffffff;
    --status-err: #c93b42;
  }
  /* ── Six curated palettes (Light) ── */
  :root[data-theme="ramulus"][data-appearance="light"] {
    --p-surface: #fbfcfa; --p-raised: #ffffff; --p-inset: #e8eee8;
    --p-text: #1d2722; --p-secondary: #57655e; --p-muted: #65746c;
    --p-border: #d6e0d8; --p-selection: #deece4; --p-accent: #276952;
    --p-button: #276952; --p-button-text: #ffffff;
  }
  :root[data-theme="paper"][data-appearance="light"] {
    --p-surface: #fdfbf7; --p-raised: #fffefa; --p-inset: #ece5d8;
    --p-text: #29231c; --p-secondary: #695d4f; --p-muted: #776b5c;
    --p-border: #e0d6c5; --p-selection: #ebe0cf; --p-accent: #8b5328;
    --p-button: #8b5328; --p-button-text: #ffffff;
  }
  :root[data-theme="rose"][data-appearance="light"] {
    --p-surface: #fdfafb; --p-raised: #ffffff; --p-inset: #efe5e8;
    --p-text: #2d1f23; --p-secondary: #6d585e; --p-muted: #7a656b;
    --p-border: #e3d3d8; --p-selection: #f1dfe4; --p-accent: #a13d56;
    --p-button: #a13d56; --p-button-text: #ffffff;
  }
  :root[data-theme="iris"][data-appearance="light"] {
    --p-surface: #fbfafd; --p-raised: #ffffff; --p-inset: #e8e5f3;
    --p-text: #211e30; --p-secondary: #5f5a75; --p-muted: #6d6884;
    --p-border: #d9d4e8; --p-selection: #e6e0f5; --p-accent: #5e4796;
    --p-button: #5e4796; --p-button-text: #ffffff;
  }
  :root[data-theme="slate"][data-appearance="light"] {
    --p-surface: #f9fbfd; --p-raised: #ffffff; --p-inset: #e6edf5;
    --p-text: #1a2535; --p-secondary: #536378; --p-muted: #627287;
    --p-border: #d3dde8; --p-selection: #dde8f5; --p-accent: #2e5c91;
    --p-button: #2e5c91; --p-button-text: #ffffff;
  }

  /* ── Six curated palettes (Dark) ── */
  :root[data-appearance="dark"] {
    color-scheme: dark;
    --p-surface: #18191e; --p-raised: #22242c; --p-inset: #101114;
    --p-text: #edeff4; --p-secondary: #9fa5b2; --p-muted: #8c93a2;
    --p-border: #2a2d36; --p-selection: #282c36; --p-accent: #d5dae5;
    --p-button: #e4e7ee; --p-button-text: #141519;
    --status-err: #f0898d;
  }
  :root[data-theme="ramulus"][data-appearance="dark"] {
    --p-surface: #171d1a; --p-raised: #202924; --p-inset: #0f1411;
    --p-text: #e8efe9; --p-secondary: #9fb0a5; --p-muted: #8a9c91;
    --p-border: #2b3630; --p-selection: #243b30; --p-accent: #84cfa8;
    --p-button: #84cfa8; --p-button-text: #121815;
  }
  :root[data-theme="paper"][data-appearance="dark"] {
    --p-surface: #1c1814; --p-raised: #26211b; --p-inset: #13100d;
    --p-text: #f1eadc; --p-secondary: #b5a998; --p-muted: #a09381;
    --p-border: #362e24; --p-selection: #3a2e20; --p-accent: #e2b77b;
    --p-button: #e2b77b; --p-button-text: #1a1510;
  }
  :root[data-theme="rose"][data-appearance="dark"] {
    --p-surface: #1d171c; --p-raised: #282026; --p-inset: #141013;
    --p-text: #f3eaee; --p-secondary: #b8a3ac; --p-muted: #a38f98;
    --p-border: #3a2d36; --p-selection: #3c2632; --p-accent: #eaa5b6;
    --p-button: #eaa5b6; --p-button-text: #1c1419;
  }
  :root[data-theme="iris"][data-appearance="dark"] {
    --p-surface: #191722; --p-raised: #23202f; --p-inset: #111017;
    --p-text: #eeecf8; --p-secondary: #aba6c4; --p-muted: #9791b3;
    --p-border: #302c3f; --p-selection: #2e2747; --p-accent: #c0adf2;
    --p-button: #c0adf2; --p-button-text: #171422;
  }
  :root[data-theme="slate"][data-appearance="dark"] {
    --p-surface: #161c25; --p-raised: #1f2734; --p-inset: #0e1218;
    --p-text: #ebf2fb; --p-secondary: #a2b3c9; --p-muted: #8d9fb8;
    --p-border: #2a3545; --p-selection: #23344c; --p-accent: #93bef2;
    --p-button: #93bef2; --p-button-text: #121923;
  }
`;

export const FLOATING_SURFACE_MS = 180;
export const FLOATING_SURFACE = `
/* Tint the surfaces without changing the opacity of the controls or text. */
:root {
  --motion-feedback: 120ms;
  --motion-surface: ${FLOATING_SURFACE_MS}ms;
  --ease-standard: cubic-bezier(0.2, 0, 0, 1);
  --ease-spring: cubic-bezier(0.18, 0.88, 0.35, 1.16);
  --radius-pill: 9999px;
  --radius-round: 50%;
  --radius-nav: 12px;
  --radius-control: 16px;
  --radius-menu: 18px;
  --radius-card: 22px;
  --radius-composer: 28px;
  --glass: ${DEFAULT_WINDOW_GLASS / 100};
  --curve: calc(var(--glass) * (2 - var(--glass)));
  --wash: color-mix(in srgb, var(--p-surface) calc(100% - var(--curve) * 32%), transparent);
  --edge: color-mix(in srgb, var(--p-text) 13%, transparent);
  --sheen: linear-gradient(165deg, rgb(255 255 255 / 27%), transparent 60%, rgb(255 255 255 / 9%));
  --rim: rgb(255 255 255 / 68%);
  --shadow: 0 1px 2px rgb(21 24 28 / 6%), 0 4px 10px -3px rgb(21 24 28 / 16%);
  --positive: #147650;
  --attention: #a54d16;
  --hover: color-mix(in srgb, var(--p-text) 8%, transparent);
  --danger: #cf3341;
  --ink: color-mix(in srgb, var(--p-text) 70%, var(--p-secondary));
  font-family: -apple-system, BlinkMacSystemFont, system-ui, "PingFang SC", "Microsoft YaHei", sans-serif;
  color: var(--p-text);
  font-size: 13px;
  user-select: none;
  -webkit-font-smoothing: antialiased;
}
:root[data-appearance="dark"] {
  --wash: color-mix(in srgb, var(--p-surface) calc(100% - var(--curve) * 25%), transparent);
  --edge: rgb(255 255 255 / 19%);
  --rim: rgb(255 255 255 / 9%);
  --sheen: linear-gradient(165deg, rgb(255 255 255 / 7%), transparent 60%, rgb(0 0 0 / 5%));
  --shadow: 0 1px 2px rgb(0 0 0 / 18%), 0 5px 11px -4px rgb(0 0 0 / 36%);
  --positive: #74dfa8;
  --attention: #ffbf8a;
}
/* A dark color-scheme canvas can otherwise paint a rectangular backdrop
   around a transparent window when the system appearance differs. */
:root[data-appearance],
body {
  color-scheme: normal;
  background: transparent;
}
`;

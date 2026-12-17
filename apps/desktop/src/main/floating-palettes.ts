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

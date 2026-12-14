# Custom Companion Avatars (`.rmcompanion`, Layered SVG Puppets & Expression Packs)

When the user asks you to design, draw, or apply a custom Companion appearance, build a clean directory containing `manifest.json` and the asset files inside a scratch folder, then apply it directly with:

```sh
"$RAMULUS_CLI_BIN" companion avatar import <dir-or-file.rmcompanion> --json
```

Useful inspection / backup / reset commands:
- `"$RAMULUS_CLI_BIN" companion avatar inspect --json`
- `"$RAMULUS_CLI_BIN" companion avatar export <out.rmcompanion> --json`
- `"$RAMULUS_CLI_BIN" companion avatar clear --json`

## Visual Craft Guidance
- Aim for a **poised, warm Nintendo / glazed-porcelain figurine** feel: soft rounded silhouettes, warm ink outlines (never harsh `#000`), gentle radial gradients, and clean contrast on both Light and Dark Workbench palettes.
- Canvas coordinate space: **`viewBox="0 0 192 208"`** with the Companion resting around `y = 180` so the independent floor contact shadow (`y ≈ 190`) grounds it naturally.
- Security rules: SVGs are sanitized automatically on ingest (`<script>`, `<foreignObject>`, SMIL `<animate>`, event handlers `on*`, and external URLs are stripped). Use pure static SVG shapes & local `<defs>` gradients — Ramulus's GPU puppet engine drives breathing, organic blinking, tail sway, gaze parallax, and hops automatically.

## 1. Layered SVG Porcelain Puppet (`kind: "layered_svg"` — Best Living Quality)
Provide transparent `192×208` SVG files for each anatomical layer:
- `body.svg` *(required unless `head.svg` is provided)* — feet, torso, paws
- `head.svg` — head silhouette, face mask, cheeks, mouth
- `ears.svg` *(optional)* — ears or antennae
- `tail.svg` *(optional)* — back tail or wings (rotates around `pivots.tail`)
- `eyes_open.svg` — calm open eyes
- `eyes_closed.svg` *(optional; if omitted, `eyes_open` smoothly scales vertically on blink)*
- `eyes_happy.svg` *(optional)* — smiling crescent eyes for `wave` / `celebrate` / pat
- `eyes_sleep.svg` *(optional)* — resting eyes for `sleeping`
- `eyes_oops.svg` *(optional)* — worried eyes for `failed`
- `acc.svg` *(optional)* — custom floating/head accessory layer with secondary lag

Example `manifest.json`:
```json
{
  "version": 1,
  "kind": "layered_svg",
  "label": "Celadon Otter",
  "frameMode": "cutout",
  "motionStyle": "poised",
  "dominantGlow": "#8ba79c",
  "showEffects": true,
  "allowAccessories": false,
  "pivots": {
    "tail": [132, 158],
    "head": [96, 138],
    "eyes": [96, 106]
  },
  "patLines": [
    "Tail gave a happy little swish.",
    "Warm celadon calm — ready whenever you are."
  ],
  "files": {
    "tail": "tail.svg",
    "body": "body.svg",
    "head": "head.svg",
    "ears": "ears.svg",
    "eyes_open": "eyes_open.svg",
    "eyes_closed": "eyes_closed.svg",
    "eyes_happy": "eyes_happy.svg"
  }
}
```

## 2. Multi-State Expression Pack (`kind: "stickers"`)
Provide transparent PNG, WebP (still or animated), GIF, APNG, or SVG portraits for any subset of poses (`idle` required; optional: `listening`, `thinking`, `running`, `waiting`, `celebrate`, `wave`, `failed`, `sleeping`, plus optional static `thumb`).

```json
{
  "version": 1,
  "kind": "stickers",
  "label": "My Companion",
  "frameMode": "cutout",
  "crop": { "scale": 1, "offsetX": 0, "offsetY": 0 },
  "motionStyle": "poised",
  "dominantGlow": "#c67d57",
  "showEffects": true,
  "files": {
    "idle": "idle.webp",
    "wave": "wave.webp",
    "thinking": "thinking.webp",
    "running": "running.webp",
    "sleeping": "sleeping.webp"
  }
}
```

## 3. Declarative Sprite Sheet (`kind: "spritesheet"`)
Provide `sheet.png` (or WebP/GIF) with `spriteSheet: { cols, rows, states }` mapping pose names to `{ row, frames, stillFrame, fps, loop }`.

## Limits
- Max `2 MiB` per file, max `8 MiB` per pack, max `24` files per pack.
- Supported formats: PNG, WebP (still & animated), GIF, JPEG, sanitized SVG.

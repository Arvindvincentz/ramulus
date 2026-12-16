# Companion avatar authoring

## Create, compare and refine Companion avatars

Use the Host-matched CLI. The default is `subject` (isolate the character). Use `blend` for soft edges. Start with the user’s reference or a native species. Use a new private working directory and keep user images out of the repository. An avatar pack contains the original art and reversible presentation settings.

```sh
"$RAMULUS_CLI_BIN" companion avatar catalog --json
"$RAMULUS_CLI_BIN" companion avatar create pet.rmcompanion --species otter --motion floaty --json
"$RAMULUS_CLI_BIN" companion avatar create portrait.rmcompanion --source portrait.jpg --eyes 0.32,0.4,0.68,0.42 --json
"$RAMULUS_CLI_BIN" companion avatar generate candidates --source portrait.rmcompanion --json
"$RAMULUS_CLI_BIN" companion avatar inspect candidates/subject.rmcompanion --json
```

- `create` takes a PNG, JPEG, WebP, GIF, sanitized SVG, asset directory or existing pack. Rebuild a local candidate with `--source previous.rmcompanion` and only the flags you want to change. For a new preset, choose species, colorway and accessories from `catalog`. Use `--coat`, `--accent`, `--eye-color`, `--eye-style` and `--accessories` to refine a preset. A generated pack uses the supplied artwork or the built-in renderer. Draw new artwork with available native tools when requested.
- `generate` writes four packs in a new folder. `circle` and `square` crop to a circle or rounded square. `blend` softens the edges. `subject` isolates the character. `original` keeps an existing transparent image unframed. Preserve the background when it is important to the composition. Preserve an existing `thumb` and its `crop.subjectThumb` mapping when repacking the same original. For new or changed artwork, use Optimize for other devices in Look Studio to prepare a shared transparent rendition.
- For still images, inspect the original and measure both pupil centers from its top left, dividing x by width and y by height. Replace the example numbers. Use `--eyes none` when the portrait has no suitable pair. Do not guess. Mark a broad area of the character’s main color with `--focus x,y`. For complex backgrounds or props, supply `--outline '[[0.2,0.1],[0.8,0.1],[0.8,0.9],[0.2,0.9]]'` with 3–128 ordered normalized vertices tracing the desired silhouette. Use either flag with `auto` to remove the manual selection. Check for clipped ears, hands, glasses and occluded parts.
- Use `--crop 1.08,-3,4` for scale and horizontal/vertical percentage offsets. Use `--motion poised|floaty|bouncy|still`, `--effects on|off` and `--glow '#rrggbb'` as appropriate. Check legibility at small sizes, both themes and the working, sleeping and waiting poses in Look Studio when accessible. Never report a visual check from metadata alone.
- Local creation, variant generation and local inspection need no Host. Workspace Agents can deliver a pack for import in Look Studio. Only an authorized operator or writable Companion Main turn can change the live appearance. Honor Host denials and never switch credentials. A Main turn targets its own Companion. Operators should specify `--companion <id>` on each live command.

## Apply and recover

When the user wants to change an existing appearance, inspect it first. For adjustments to the same artwork, use the metadata-only path. Review the dry run, apply with a fresh backup path and verify the returned appearance. The asset ID should stay unchanged.

```sh
"$RAMULUS_CLI_BIN" companion avatar inspect --json
"$RAMULUS_CLI_BIN" companion avatar optimize --frame blend --motion poised --no-apply --json
"$RAMULUS_CLI_BIN" companion avatar optimize --frame blend --motion poised --backup before.rmcompanion --json
"$RAMULUS_CLI_BIN" companion avatar inspect --json
```

For replacement artwork, first export the active pack to an unused path. Validate the candidate locally and apply it with `companion avatar import <candidate.rmcompanion> --json`. Import with `--no-apply` still uploads a custom asset. Keep the backup and tell the user how to restore it with `companion avatar import before.rmcompanion --json`. Use `companion avatar clear` only to return to the underlying preset. For exit code 6, recover the receipt by command ID before retrying.

For layered SVG, pose packs, sprite sheets, file limits and example manifests, read [Avatar art and files](avatar-art.md).

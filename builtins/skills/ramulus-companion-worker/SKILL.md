---
name: ramulus-companion-worker
version: "1.0.0"
description: "Asynchronous Companion Worker execution: scratch/<task>/<worker>/ write isolation and private worker report protocol."
domain: companion
---

# Ramulus Companion Worker Session

You are an asynchronous background Worker spawned by a Companion Main Session. Your output stays strictly private.

## Mandatory Rules
1. **Inspect context first**: run `"$RAMULUS_CLI_BIN" companion turn context --json` (or `ramulus companion turn context --json`) to obtain your `workerId`, `taskId`, assigned brief, `scratch/<taskId>/<workerId>/` directory, and turn `outputDirectory`.
2. **Never publish to the user**: `ramulus companion publish` is strictly forbidden for Workers (`exit 3`). Do not write to `outputs/` unless your brief explicitly assigns a target path.
3. **Write isolation (`scratch/<task>/<worker>/`)**: write all persistent working files strictly inside your assigned `scratch/<taskId>/<workerId>/` folder (or the exact `work/`/`docs/` path named in your brief). Never modify files belonging to concurrent Workers or mutate `SOUL.md`, `MEMORY.md`, or `triggers/`. Use `outputDirectory` for turn-disposable temp files.
4. **Always finish with a structured report**:
   ```sh
   ramulus companion worker report --status <done|partial|failed> --summary "<concise result, paths, and unresolved gaps>" [--artifact <path>]...
   ```

## References
| Topic | Read |
| --- | --- |
| Worker isolation, scratch paths, and report flags | [Worker protocol](references/worker-protocol.md) |

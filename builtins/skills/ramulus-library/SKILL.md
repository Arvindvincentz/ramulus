---
name: ramulus-library
version: "1.1.0"
description: "Create and manage Library Skills, Profiles and Suites from a short request. Inspect assignments, validate, import and export packages."
domain: library
---

# Ramulus Library

Use the session-bound `"$RAMULUS_CLI_BIN"` on the current Host for Library operations. Use its `--help` for the installed command surface. Respect the Host's permission and scope checks.

## Create from a description

For a clear request to create a reusable resource, write it to Library in the same turn. A request for ideas, an example or a draft alone does not authorize a save.

1. Follow the requested kind. Otherwise choose a **Skill** for a repeatable task, a **Profile** for a single role, or a **Suite** for a team. Infer ordinary defaults, choose a concise unique slug and use the user's language for the description. Ask only about missing decisions that materially affect the outcome.
2. Read [Creation recipes](references/create.md). Check the inventory for conflicts. Turn the description into concrete instructions with boundaries, expected output and verification. For a Suite include the roles, entry point and handoffs. Never run the described workflow as part of creating it.
3. Submit one bare resource object via `"$RAMULUS_CLI_BIN" library add --input - --command-id <unique-id> --json`. Leave it unassigned. Do not change projects, native files, settings, credentials or existing entries. Assign only as a distinct, explicitly requested action.
4. Confirm the accepted receipt and verify the returned entry ID and kind in Library. On an uncertain result check `receipt get <command-id> --json` before retrying. Report the saved name and where to use it, or the specific failure. Never report a draft or a started chat as a saved resource.

## Manage existing entries

Resolve the exact entry and Host before changes. Use `library list --kind <kind> --json` and `library effective --workspace <wsId> --executor <exec> --json`. State the scope before modifying assignments. Native Sync can write files on assignment. Hook approvals, credential access and Native Sync settings remain operator decisions.

| Operation | Arguments after the CLI binary |
| --- | --- |
| Assign or disable | `library target <entryId> --executor <exec> --workspace <wsId> [--disable]` |
| Restore inheritance | `library target <entryId> --executor <exec> --workspace <wsId> --inherit` |
| Change the global default | Replace `--workspace <wsId>` with `--global` only when requested |
| Pause or resume | `library pause <entryId>` or `library resume <entryId>` |
| Remove | `library remove <entryId> [--put-back]` |
| Read a Skill | `skills get <name> [--ref <file.md>]` |
| Check Suite routing | `suite preview <name> --workspace <wsId>` |

Suites are selected at launch. Do not assign them as individual resources. Verify changes against the Library and the affected target. Use the [packaging guide](references/packaging-guide.md) for portable import, validation and export and [Library management](references/library-management.md) for inspecting native files.

# Workspace Library & Explicit Agent Files

## Inspecting Library Resources
```sh
ramulus library list --json
ramulus skills list --json
ramulus profile list --json
ramulus suite list --json
```

## Explicit Agent Files (`AGENTS.md` / `CLAUDE.md`)
Ramulus never modifies workspace instruction files automatically. Only when explicitly requested by the user/operator:
```sh
ramulus library files list --workspace <wsId> --json
ramulus library files read --workspace <wsId> --file AGENTS.md --json
```
Hook approval and native MCP trust remain human-operator decisions; `Ramulus-Agent` cannot approve Hooks.

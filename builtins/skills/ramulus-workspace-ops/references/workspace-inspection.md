# Workspace Inspection & Dispatch

## Locating & Listing
```sh
ramulus project list --json
ramulus workspace list --project <projectId> --json
ramulus workspace locate . --json
```

## Files, Changes & Diffs
```sh
ramulus workspace files <wsId> --path src --json
ramulus workspace changes <wsId> --json
ramulus workspace diff <wsId> --path src/app.ts --json
```

## Managing Projects (`all_projects` scope by default)
- Non-read-only, unfenced Agents can create, rename, and group non-personal Projects (`project delete` and editing the `Personal` Project remain human-only):
  - `ramulus project create <name> [--group <groupKey>] --json`
  - `ramulus project rename <projectId> <newName> --json`
  - `ramulus project set-group <projectId> <groupKey|--clear> --json`
- Check `scope.projectScope` in `ramulus context --json`. When the Host sets `current_project`, Project creation and targeting other Projects (including omitting `--project` on `workspace add`/`create`) are blocked; only your current non-personal Project is mutable.
- `Personal` stays isolated from other workspaces even under `all_projects`.

## Creating & Reconciling Workspaces (requires `workspace.register`)
- Attach existing directory: `ramulus workspace add /abs/path --project <projId> --json`
- Create empty / git-init directory: `ramulus workspace create /abs/dest --mode git-init --project <projId> --json`
- Clone repository: `ramulus workspace create /abs/dest --mode clone --url <url> --project <projId> --json`
- Recover an interrupted create/clone: `ramulus workspace reconcile <opId> --json`

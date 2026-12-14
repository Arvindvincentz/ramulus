# Ramulus Identifiers, Native Session IDs, and Clickable References

When referencing Ramulus objects in user-facing Markdown replies, reports, Companion messages, or Spec documents, prefer canonical Markdown links (`[Descriptive Title](ramulus://...)`). The Workbench renders these links as interactive capsule chips with live icons, status indicators, hover metadata, and one-click split navigation, while cleanly degrading to readable labels in plain-text exports and speech.

## Canonical `ramulus://` Links

| Target | Canonical Markdown Link |
| --- | --- |
| Agent conversation | `[Auth Refactor](ramulus://agent/<agentId>)` (or `ramulus://agent/<hostId>/<agentId>?turn=<n>`) |
| Ramulus History session | `[Prior Debug Session](ramulus://session/ramulus/<agentId>)` |
| Native CLI / ACP session | `[Codex Session](ramulus://session/native/<executor>/<urlEncodedNativeId>)` (optional `?host=<hostId>`) |
| Workspace / Worktree | `[feat/auth](ramulus://workspace/<workspaceId>)` |
| Project | `[Ramulus](ramulus://project/<projectId>)` |
| Coordination / Task DAG | `[Release DAG](ramulus://coordination/<coordinationId>)` |
| Delegated Assignment | `[Verify Auth](ramulus://assignment/<assignmentId>)` |
| Structured Agent Report | `[Audit Findings](ramulus://report/<reportId>)` (optional `?assignment=<assignmentId>`) |
| Cross-Agent Question | `[Schema Choice](ramulus://question/<questionId>)` |
| Companion / Companion Matter | `[Ramulus](ramulus://companion/<companionId>)`, `[Q4 Launch](ramulus://matter/<slug>)` |
| Spec Change / File | `[Proposal](ramulus://spec/<sourceId>/<relPath>?change=<changeId>)` |
| Scheduled Plan | `[Nightly Audit](ramulus://plan/<scheduleId>)` |
| Computer Session | `[Preview Window](ramulus://computer/<sessionId>)` |
| Attached Artifact | `[Summary PDF](artifact:<name>)` or `[Summary PDF](ramulus://artifact/<name>)` |
| Workspace File / Line | `[server.ts:42](src/server.ts#L42-L60)` or `ramulus://file/<workspaceId>/<path>#L42` |
| Workspace Diff | `[Review Diff](ramulus://diff/<workspaceId>/<path>)` |

## Rules & Compatibility
1. **Never fabricate IDs**: only link IDs observed from `ramulus context --json`, CLI `--json` results, or tool outputs.
2. **Use descriptive link text**: write `[Auth Audit](ramulus://agent/a-...)` rather than `[a-...](ramulus://agent/a-...)` so exports and speech read naturally.
3. **URL-encode colons and slashes in Native Session IDs**: e.g., `custom:my-acp` -> `custom%3Amy-acp`, `sess/42` -> `sess%2F42`.
4. **Broad fallback compatibility**: the Workbench also recognizes `ramulus:<agentId>`, `native:[<hostId>:]<executor>:<nativeId>`, `<executor>:<nativeId>`, `artifact:<name>`, `ramulus://run/<runId>`, and live Host-verified bare IDs (`a-*`, `w-*`, `asgn-*`, `cord-*`, `rep-*`, `spc-*`, `s-*`, `r-*`, `cs-*`, and known active/prior native session IDs), while never rewriting code fences or unknown strings.
5. **CLI interoperability**: use `"$RAMULUS_CLI_BIN" resolve <id-or-uri> --json` to inspect or canonicalize any Ramulus ID, Native Session ID, or `ramulus://` URI; `agent show/context/send/read`, `history show`, and `--ref` flags accept `ramulus://` URIs directly.

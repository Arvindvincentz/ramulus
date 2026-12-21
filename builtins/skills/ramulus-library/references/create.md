# Creating a Library resource

Pass a single resource as JSON on stdin. Use `text` for Markdown instructions. Keep the name within 64 lowercase ASCII letters, digits and single separating hyphens. Use a nonempty description within 256 characters and nonempty text within 32,768 characters. Adapt the examples to the request. Do not create example data.

Inspect the relevant catalog with `skills list`, `profile list` or `suite list` as well as `library list --kind <kind>`. Avoid shadowing built-ins. If the requested resource already exists, reuse a confirmed match or offer a distinct name. Do not overwrite it.

## Skill

```json
{
  "kind": "skill",
  "name": "weekly-summary",
  "description": "Summarize the week's commits with risks and next steps.",
  "text": "Read the commits for the requested week. Group related changes, cite commit IDs and separate confirmed risks from open questions. Return a concise report without publishing it."
}
```

## Profile

Use read-only access for reviewers and researchers. Set access to `workspace` for a role that needs to edit files. Omit model and executor to use existing routing.

```json
{
  "kind": "profile",
  "name": "layout-reviewer",
  "description": "Review responsive layouts and keyboard navigation.",
  "text": "Check mobile and desktop layouts and keyboard focus order. Report reproducible issues with the viewport, affected control and proposed fix. Leave files unchanged.",
  "access": "read-only",
  "archetype": "critic"
}
```

## Suite

Bundle the roles in the same entry. Each role is a Profile. Use unique role names, choose one entry role and make all rule and gate references resolve. Keep work in the same workspace by default. Do not introduce parallel writers, remote dispatch or publication unless requested.

```json
{
  "kind": "suite",
  "name": "docs-review-team",
  "description": "Draft and review a technical document.",
  "text": "The author drafts the document and asks the reviewer to verify its claims. Address the review before returning the final draft.",
  "profiles": [
    {"kind":"profile","name":"author","description":"Draft the document.","text":"Prepare the draft, request a review, then revise it.","access":"workspace","archetype":"chronicler"},
    {"kind":"profile","name":"fact-checker","description":"Check claims and sources.","text":"Review the draft against sources and report unsupported claims.","access":"read-only","archetype":"critic"}
  ],
  "orchestration": {
    "schemaVersion": 1,
    "mode": "hub-spoke",
    "entryProfile": "author",
    "worktreePolicy": "optional",
    "delegationRules": [
      {"fromProfile":"author","toProfiles":["fact-checker"],"allowedScopes":["same-workspace"],"defaultGate":"auto","requireExplicitReport":true}
    ],
    "acceptanceGates": []
  }
}
```

## Save and verify

Use a quoted heredoc or equivalent stdin handling so shell interpolation cannot execute prompt text. Keep the original command ID and payload for recovery.

```sh
"$RAMULUS_CLI_BIN" library add --input - --command-id "$command_id" --json <<'RESOURCE'
<one complete JSON object>
RESOURCE
```

Read back the entry with `library list --kind <kind> --json --full`. Match its ID against the receipt and check that it has no targets. Check `profile show <name> --json` for a saved role or `suite preview <name> --json` for a team. Report unresolved dependencies separately from a successful save. Users can select the result from Library or New Agent. A Skill can be assigned later from Library.

## Summary

<!-- Briefly explain what this PR changes and why. -->

## Compatibility and rollout

<!-- Link the issue or decision. Identify changes to released interfaces, data, configuration or mixed-version behavior. Include migration, recovery and user-facing release notes when applicable. -->

## Verification

- [ ] Lightweight feedback (`pnpm verify:local`) and review of the submitted diff recorded
- [ ] Current PR CI gate and [acceptance tiers](https://github.com/ramulus-ai/ramulus/blob/main/docs/en/engineering/verification.md#acceptance-tiers) checked before merge
- [ ] Visual evidence attached where helpful (short video for animations, complex interactions, multi-step UI flows, or dynamic visual effects; screenshots/before-after for frontend or styling changes; supporting images whenever they aid understanding)
- [ ] Bilingual docs / `packages/i18n` parity updated (if user-facing)
- [ ] `host.db` forward migration included (if `SCHEMA_VERSION` changed)
- [ ] No secrets, tokens, or personal machine paths included

### Acceptance evidence and remaining risk

- Head / base / tested merge SHA and CI link (include attempt)
- Covered scenarios, commands and observations (separate development runs from PR CI)
- Visual review findings and relevant native or live checks
- Missing, failed or blocked checks and remaining risk

<!-- Keep pending checks unchecked. A draft can start CI before acceptance is complete.
Recommended visual media (scrubbed of private data):
- Animations, complex interactions, multi-step interaction flows, or dynamic visual effects: prefer a short video/recording (note if frames are sampled or include a slow-motion pass; if unavailable, explain why and share key frames).
- Frontend, layout, theme, or styling changes (static visuals): attach relevant screenshots across affected states/viewports/themes (and before/after views when fixing visual issues).
- Any change where visuals aid understanding: attach diagrams, annotated captures, or screenshots when they help reviewers grasp the context faster. -->

## AI disclosure

<!-- Best-effort summary of AI assistance involved across this PR (write `None` and remove the table if no AI tools were used).
Because a PR may span orchestration graphs, workflows, subagents, or mid-task switches rather than a single session, capture each known agent/runtime, model, and thinking effort involved across planning, implementation, review, verification, or docs.

Preferred format (not a hard requirement):
1. Flow diagram (`mermaid` `flowchart LR`) — best for orchestration graphs, multi-step workflows, subagents, or switches (pair with the table below, or put `agent / model / effort` directly on each node; see https://github.com/ramulus-ai/ramulus/blob/main/CONTRIBUTING.md#ai-disclosure for a copyable example).
2. Table — concise default, and enough on its own for simple or single-agent PRs.
3. Brief note or omitted — allowed when impractical, though discouraged when AI meaningfully assisted.

Exhaustive tracking of every minor or transient invocation is not required — aim for accurate, practical coverage. Use `default`, `n/a`, or `unknown` when a setting does not apply or is unavailable, and omit secrets, private endpoints, or personal machine paths. -->

| Agent / runtime | Model | Thinking effort | Role / stage (optional) |
| --- | --- | --- | --- |
| <!-- e.g. Codex, Claude Code, Antigravity, built-in --> | <!-- e.g. model name --> | <!-- e.g. low, medium, high, xhigh, default, n/a, unknown --> | <!-- e.g. primary, coordinator graph, subagent, review, verification --> |

## Licensing

- [ ] I have authority to contribute this work and have identified third-party sources, licenses and required notices.

By submitting this pull request, I confirm that my contribution is made under the [Apache License 2.0](LICENSE) (or MIT for `native/computer/`).

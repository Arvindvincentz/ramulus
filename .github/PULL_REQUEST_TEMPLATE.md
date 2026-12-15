## Summary

<!-- Briefly explain what this PR changes and why. -->

## Compatibility and rollout

<!-- Link the issue or decision. Identify changes to released interfaces, data, configuration or mixed-version behavior. Include migration, recovery and user-facing release notes when applicable. -->

## Verification

- [ ] Focused local checks pass (`pnpm verify:fast` / `pnpm verify:changed`; `pnpm computer:test --changed` if `native/computer/` changed)
- [ ] Affected [acceptance tiers](https://github.com/ramulus-ai/ramulus/blob/main/docs/en/engineering/verification.md#acceptance-tiers), local evidence, and any paths deferred to online CI are recorded below
- [ ] Visual evidence attached where helpful (short video for animations, complex interactions, multi-step UI flows, or dynamic visual effects; screenshots/before-after for frontend or styling changes; supporting images whenever they aid understanding)
- [ ] Bilingual docs / `packages/i18n` parity updated (if user-facing)
- [ ] `host.db` forward migration included (if `SCHEMA_VERSION` changed)
- [ ] No secrets, tokens, or personal machine paths included

### Acceptance evidence and remaining risk

<!-- Include the tested revision, relevant commands, observations, and any follow-up before release.
Recommended visual media (scrubbed of private data):
- Animations, complex interactions, multi-step interaction flows, or dynamic visual effects: prefer a short video/recording (note if frames are sampled or include a slow-motion pass; if unavailable, explain why and share key frames).
- Frontend, layout, theme, or styling changes (static visuals): attach relevant screenshots across affected states/viewports/themes (and before/after views when fixing visual issues).
- Any change where visuals aid understanding: attach diagrams, annotated captures, or screenshots when they help reviewers grasp the context faster. -->

## Licensing

- [ ] I have authority to contribute this work and have identified third-party sources, licenses and required notices.

By submitting this pull request, I confirm that my contribution is made under the [Apache License 2.0](LICENSE) (or MIT for `native/computer/`).

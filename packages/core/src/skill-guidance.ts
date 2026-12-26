/** A requested target is a constraint. The fallback order applies only to unspecified web tasks. */
export function browserTargetGuidance(browserEnabled: boolean, computerEnabled: boolean): string {
  const userBrowser = computerEnabled ? "`ramulus-computer`" : "an authorized connection";
  const target = `Honor requested browser/profile/tab. “Use Chrome” → ${userBrowser} (actual window). Keep signed-in tabs.`;
  return browserEnabled
    ? `${target} Other web/DOM → built-in \`ramulus-browser\` (\`--backend desktop_bridge\`) → ${userBrowser} (user’s existing profile) → headless if suitable.`
    : `${target} Otherwise prefer the user's existing profile.`;
}

/** Shared by the staged fallback index and the built-in executor's progressive catalog. */
export function builtinSkillRoutingSteps(skills: readonly { name: string }[]): string[] {
  const names = new Set(skills.map((skill) => skill.name));
  const browser = names.has("ramulus-browser");
  const computer = names.has("ramulus-computer");
  const steps = ["Use native tools first for code, files, single-tree Git and CLI tests."];
  if (browser || computer) {
    steps.push(
      browserTargetGuidance(browser, computer) +
        " Resolve the target from available context. If still unclear or missing, ask before switching. Skip disabled tools.",
    );
    steps.push(
      "For action requests, inspect, act and verify through completion within permissions. Handle routine steps without asking. Refresh stale controls and try another safe method on the same target. Check uncertain outcomes before retrying. For advice or read-only work, only observe.",
    );
  }
  if (browser) {
    steps.push(
      "Use `ramulus-browser` for page content, forms, in-page dialogs, dev servers, DOM, console and network in Ramulus sessions. It cannot attach to the user’s Chrome profile. Reuse the matching session. Avoid `auto` when opening a new Desktop session because it can fall back to headless.",
    );
  }
  if (computer) {
    steps.push(
      "Use background `ramulus-computer` for native apps, OS dialogs, requested screen recording or a user browser without a matching browser connection. Verify the existing window in `targets` and prefer background input. For a system file picker, handle only the dialog, then return to the original tab to verify. Never substitute the primary display.",
    );
  }
  if (names.has("ramulus-computer-live")) {
    steps.push(
      "Start `ramulus-computer-live` only for an explicit “Go Live” request. Walkthroughs, real-time updates, recording and failed background input never imply consent. Continue only a verified active Live session bound to this task. Respect Guide or Act and yield on takeover.",
    );
  }
  if (browser || computer) {
    steps.push(
      "Hand off login, 2FA, CAPTCHAs and sensitive approvals in the original session with `handoff --wait`. Never bypass security gates.",
    );
  }
  if (names.has("ramulus-worktree")) {
    steps.push(
      "Use `ramulus-worktree` to isolate parallel writes. In a writable Git workspace, use `worktree create` for a new checkout or `worktree transfer` to continue the conversation there. Inspect with `list`, `diff` or `check-conflicts`.",
    );
  }
  if (names.has("ramulus-native-cli")) {
    steps.push(
      "For GitHub, Android and Xcode tasks use the official CLI on the task Host. Read `ramulus-native-cli` to check availability. If a needed tool is missing, point the user to Settings → Native CLI tools on that Host.",
    );
  }
  if (names.has("ramulus-video-studio")) {
    steps.push(
      "For requested video edits or exports read `ramulus-video-studio` for `computer studio`. Skip Studio for routine tasks, screenshots and raw capture. Never start recording from an edit request.",
    );
  }
  if (
    names.has("ramulus-genui") &&
    !names.has("ramulus-companion-worker") &&
    !names.has("ramulus-companion-delegate")
  ) {
    steps.push(
      "Before the final reply use `ramulus-genui` once for charts, flows, timelines, 3+ options, UI evidence or multi-state findings. Keep simple answers in prose.",
    );
  }
  return steps.map((step, index) => `${index + 1}. ${step}`);
}

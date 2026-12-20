// Deferred Companion destination stylesheets: loaded on demand whenever any Companion sidebar/panel/view mounts.
// `companion-avatar.css` is colocated in `CompanionAvatar.tsx` so cold boots without a rendered Companion never parse it.
import "./companion-panel.css";
import "./companion-shell.css";
import "./companion-stream.css";
import "./companion-workspace.css";
import "./companion-mobile.css";
import "./companion-create.css";

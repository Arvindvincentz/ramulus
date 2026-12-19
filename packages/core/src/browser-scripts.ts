// Pure browser-side JS snippet generators shared by Desktop Live Bridge and Headless CDP Fallback.
// Extracts compact interactive/structural DOM snapshots with stable `@e1` ref tokens, executes
// semantic element actions, checks password-field safety, and evaluates wait predicates cleanly.
import type { BrowserActInput, BrowserWaitInput } from "./browser.ts";

const SAFE_QUERY_SELECTOR_HELPER = `
    const safeQuery = (sel) => {
      try {
        return { ok: true, el: document.querySelector(sel) };
      } catch (err) {
        const playwrightPseudo = /:has-text\\(|:text\\(|>>|\\btext=/.test(sel);
        const hint = playwrightPseudo
          ? "Playwright pseudo-selectors (:has-text, :text, >>) are not valid CSS."
          : (err && err.message ? String(err.message) : "SyntaxError");
        return {
          ok: false,
          code: "invalid_selector",
          message: "Invalid CSS selector \\"" + sel + "\\": " + hint + " Use a standard CSS selector or run \`ramulus browser snapshot\` and target an @e1 ref.",
        };
      }
    };
`;

export function buildBrowserSnapshotScript(options: {
  interactiveOnly?: boolean;
  selector?: string;
  maxNodes?: number;
}): string {
  const interactiveOnly = options.interactiveOnly !== false;
  const rootSelector = options.selector ?? null;
  const maxNodes = Math.max(10, Math.min(500, options.maxNodes ?? 200));
  return `(() => {
    const ROOT_SELECTOR = ${JSON.stringify(rootSelector)};
    const INTERACTIVE_ONLY = ${JSON.stringify(interactiveOnly)};
    const MAX_NODES = ${maxNodes};
${SAFE_QUERY_SELECTOR_HELPER}
    let root = document.body || document.documentElement;
    if (ROOT_SELECTOR) {
      const qr = safeQuery(ROOT_SELECTOR);
      if (!qr.ok) {
        return {
          url: location.href,
          title: document.title || "",
          viewport: { width: window.innerWidth || 0, height: window.innerHeight || 0 },
          nodes: [],
          textExcerpt: "",
          errorCode: qr.code,
          errorMessage: qr.message,
        };
      }
      root = qr.el;
    }
    if (!root) {
      return {
        url: location.href,
        title: document.title || "",
        viewport: { width: window.innerWidth || 0, height: window.innerHeight || 0 },
        nodes: [],
        textExcerpt: "",
      };
    }
    const INTERACTIVE_TAGS = new Set(["A", "BUTTON", "INPUT", "TEXTAREA", "SELECT", "OPTION", "SUMMARY", "LABEL"]);
    const INTERACTIVE_ROLES = new Set([
      "button", "link", "textbox", "searchbox", "combobox", "listbox", "option",
      "checkbox", "radio", "switch", "tab", "menuitem", "menuitemcheckbox",
      "menuitemradio", "slider", "spinbutton", "treeitem",
    ]);
    const STRUCTURAL_TAGS = new Set(["H1", "H2", "H3", "H4", "MAIN", "NAV", "DIALOG", "FORM", "SECTION", "ARTICLE"]);

    const visibleRect = (el) => {
      const style = window.getComputedStyle(el);
      if (style.display === "none" || style.visibility === "hidden" || parseFloat(style.opacity || "1") === 0) return null;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0 ? rect : null;
    };

    const isSensitive = (el) => {
      if (el.tagName === "INPUT") {
        const type = (el.getAttribute("type") || "").toLowerCase();
        if (type === "password") return true;
        const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
        if (ac.includes("password") || ac.includes("cc-number") || ac.includes("cc-csc")) return true;
      }
      return false;
    };

    const cssSelector = (el) => {
      if (el.id && /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(el.id)) return "#" + el.id;
      const testId = el.getAttribute("data-testid") || el.getAttribute("data-test");
      if (testId) return '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]';
      const parts = [];
      let cur = el;
      let depth = 0;
      while (cur && cur.nodeType === 1 && depth < 5) {
        let seg = cur.tagName.toLowerCase();
        if (cur.id && /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(cur.id)) {
          parts.unshift("#" + cur.id);
          break;
        }
        const parent = cur.parentElement;
        if (parent) {
          const sibs = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
          if (sibs.length > 1) seg += ":nth-of-type(" + (sibs.indexOf(cur) + 1) + ")";
        }
        parts.unshift(seg);
        cur = parent;
        depth += 1;
      }
      return parts.join(" > ");
    };

    const roleOf = (el) => {
      const explicit = (el.getAttribute("role") || "").trim().toLowerCase();
      if (explicit) return explicit;
      const tag = el.tagName;
      if (tag === "A" && el.hasAttribute("href")) return "link";
      if (tag === "BUTTON") return "button";
      if (tag === "TEXTAREA") return "textbox";
      if (tag === "SELECT") return "combobox";
      if (tag === "INPUT") {
        const t = (el.getAttribute("type") || "text").toLowerCase();
        if (t === "checkbox") return "checkbox";
        if (t === "radio") return "radio";
        if (t === "submit" || t === "button" || t === "reset") return "button";
        if (t === "search") return "searchbox";
        if (t === "range") return "slider";
        return "textbox";
      }
      if (/^H[1-6]$/.test(tag)) return "heading";
      return tag.toLowerCase();
    };

    const labelOf = (el) => {
      const aria = (el.getAttribute("aria-label") || "").trim();
      if (aria) return aria.slice(0, 120);
      const labelledBy = el.getAttribute("aria-labelledby");
      if (labelledBy) {
        const text = labelledBy.split(/\\s+/).map((id) => document.getElementById(id)?.textContent?.trim() || "").filter(Boolean).join(" ");
        if (text) return text.slice(0, 120);
      }
      if (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT") {
        const ph = (el.getAttribute("placeholder") || el.getAttribute("name") || "").trim();
        if (ph) return ph.slice(0, 120);
      }
      const txt = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim();
      return txt.slice(0, 120);
    };

    const refMap = new Map();
    const nodes = [];
    let counter = 0;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let cur = walker.currentNode;
    while (cur && nodes.length < MAX_NODES) {
      if (cur instanceof HTMLElement) {
        const tag = cur.tagName;
        const explicitRole = (cur.getAttribute("role") || "").trim().toLowerCase();
        const maybeInteractive =
          INTERACTIVE_TAGS.has(tag) ||
          (explicitRole && INTERACTIVE_ROLES.has(explicitRole)) ||
          cur.isContentEditable ||
          cur.getAttribute("tabindex") === "0" ||
          typeof cur.onclick === "function";
        if (maybeInteractive || (!INTERACTIVE_ONLY && STRUCTURAL_TAGS.has(tag))) {
          const rect = visibleRect(cur);
          if (rect) {
            const role = explicitRole || roleOf(cur);
            counter += 1;
            const ref = "e" + counter;
            refMap.set(ref, cur);
            const sensitive = isSensitive(cur);
            const node = {
              ref,
              role,
              tag: tag.toLowerCase(),
              name: labelOf(cur),
              selector: cssSelector(cur),
              bounds: {
                x: Math.round(rect.x),
                y: Math.round(rect.y),
                width: Math.round(rect.width),
                height: Math.round(rect.height),
              },
            };
            if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
              const type = (cur.getAttribute("type") || "").toLowerCase();
              if (type) node.type = type;
              if (!sensitive && typeof cur.value === "string" && cur.value.length > 0) {
                node.value = cur.value.slice(0, 120);
              }
            }
            if (tag === "A") {
              const href = cur.getAttribute("href");
              if (href) node.href = href.slice(0, 200);
            }
            if (cur.hasAttribute("disabled") || cur.getAttribute("aria-disabled") === "true") node.disabled = true;
            if ("checked" in cur && typeof cur.checked === "boolean" && (cur.type === "checkbox" || cur.type === "radio")) {
              node.checked = cur.checked;
            }
            if (document.activeElement === cur) node.focused = true;
            if (sensitive) node.sensitive = true;
            nodes.push(node);
          }
        }
      }
      cur = walker.nextNode();
    }
    globalThis.__ramulusBrowserRefs = refMap;
    const rawText = (root.innerText || "").replace(/\\s+/g, " ").trim();
    return {
      url: location.href,
      title: document.title || "",
      viewport: { width: window.innerWidth || 0, height: window.innerHeight || 0 },
      nodes,
      textExcerpt: rawText.slice(0, 1600),
    };
  })()`;
}

export function buildBrowserActScript(
  input: Pick<BrowserActInput, "ref" | "selector" | "op" | "value" | "key" | "deltaX" | "deltaY">,
  options: { blockPasswordFields?: boolean } = {},
): string {
  const blockPasswordFields = options.blockPasswordFields !== false;
  return `(() => {
    const INPUT = ${JSON.stringify(input)};
    const BLOCK_PASSWORD = ${JSON.stringify(blockPasswordFields)};
    const refs = globalThis.__ramulusBrowserRefs instanceof Map ? globalThis.__ramulusBrowserRefs : null;
${SAFE_QUERY_SELECTOR_HELPER}
    const findEl = () => {
      if (INPUT.ref && refs) {
        const byRef = refs.get(INPUT.ref) || refs.get(INPUT.ref.replace(/^@/, ""));
        if (byRef && byRef.isConnected) return { ok: true, el: byRef };
      }
      if (INPUT.selector) {
        const qr = safeQuery(INPUT.selector);
        if (!qr.ok) return qr;
        if (qr.el) return { ok: true, el: qr.el };
      }
      return { ok: true, el: null };
    };

    const isSensitive = (el) => {
      if (!el || el.tagName !== "INPUT") return false;
      const type = (el.getAttribute("type") || "").toLowerCase();
      if (type === "password") return true;
      const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
      return ac.includes("password") || ac.includes("cc-number") || ac.includes("cc-csc");
    };

    const position = (target) => {
      if (!BLOCK_PASSWORD || !target || target === document.body || target === document.documentElement ||
          isSensitive(target) || !target.getBoundingClientRect) return;
      const rect = target.getBoundingClientRect();
      const left = Math.max(0, rect.left);
      const top = Math.max(0, rect.top);
      const right = Math.min(innerWidth, rect.right);
      const bottom = Math.min(innerHeight, rect.bottom);
      if (right > left && bottom > top) {
        return { nx: (left + right) / (2 * innerWidth), ny: (top + bottom) / (2 * innerHeight) };
      }
    };

    if (INPUT.op === "scroll" && !INPUT.ref && !INPUT.selector) {
      window.scrollBy(INPUT.deltaX || 0, INPUT.deltaY || 400);
      return { ok: true, url: location.href, title: document.title || "" };
    }

    if (INPUT.op === "press" && !INPUT.ref && !INPUT.selector) {
      const target = document.activeElement || document.body;
      const cursor = position(target);
      const key = INPUT.key || INPUT.value || "Enter";
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      target.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }));
      return { ok: true, url: location.href, title: document.title || "", cursor };
    }

    const lookup = findEl();
    if (!lookup.ok) {
      return { ok: false, code: lookup.code, message: lookup.message };
    }
    const el = lookup.el;
    if (!el) {
      return { ok: false, code: "element_not_found", message: "Target element not found; run snapshot again." };
    }
    if (BLOCK_PASSWORD && isSensitive(el)) {
      return { ok: false, code: "password_field_blocked", message: "Refused to interact with password or payment field; request human handoff." };
    }

    if (typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    }

    const cursor = position(el);
    const setNativeValue = (target, val) => {
      const proto = target.tagName === "TEXTAREA"
        ? HTMLTextAreaElement.prototype
        : target.tagName === "SELECT"
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, "value");
      if (desc && desc.set) desc.set.call(target, val);
      else target.value = val;
      target.dispatchEvent(new Event("input", { bubbles: true }));
      target.dispatchEvent(new Event("change", { bubbles: true }));
    };

    switch (INPUT.op) {
      case "focus":
        el.focus?.();
        break;
      case "hover":
        el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        el.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false }));
        break;
      case "click":
        el.focus?.();
        el.click();
        break;
      case "dblclick":
        el.focus?.();
        el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
        break;
      case "fill":
        el.focus?.();
        if (el.isContentEditable) {
          el.textContent = INPUT.value ?? "";
          el.dispatchEvent(new Event("input", { bubbles: true }));
        } else {
          setNativeValue(el, INPUT.value ?? "");
        }
        break;
      case "type":
        el.focus?.();
        if (el.isContentEditable) {
          el.textContent = (el.textContent || "") + (INPUT.value ?? "");
          el.dispatchEvent(new Event("input", { bubbles: true }));
        } else {
          setNativeValue(el, (el.value || "") + (INPUT.value ?? ""));
        }
        break;
      case "select":
        el.focus?.();
        setNativeValue(el, INPUT.value ?? "");
        break;
      case "check":
        if ("checked" in el && !el.checked) el.click();
        break;
      case "uncheck":
        if ("checked" in el && el.checked) el.click();
        break;
      case "press": {
        el.focus?.();
        const key = INPUT.key || INPUT.value || "Enter";
        el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        el.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }));
        if (key === "Enter" && el.form && typeof el.form.requestSubmit === "function") {
          el.form.requestSubmit();
        }
        break;
      }
      case "scroll":
        el.scrollBy?.(INPUT.deltaX || 0, INPUT.deltaY || 400);
        break;
      case "scroll_into_view":
        break;
    }
    return { ok: true, url: location.href, title: document.title || "", cursor };
  })()`;
}

export function buildBrowserWaitCheckScript(
  input: Pick<BrowserWaitInput, "until" | "selector" | "text" | "url">,
): string {
  return `(() => {
    const INPUT = ${JSON.stringify(input)};
    const url = location.href;
    const title = document.title || "";
${SAFE_QUERY_SELECTOR_HELPER}
    switch (INPUT.until) {
      case "load":
      case "networkidle":
        return { matched: document.readyState === "complete", url, title };
      case "selector": {
        if (!INPUT.selector) return { matched: false, url, title };
        const qr = safeQuery(INPUT.selector);
        if (!qr.ok) return { matched: false, url, title, errorCode: qr.code, errorMessage: qr.message };
        return { matched: Boolean(qr.el), url, title };
      }
      case "gone":
        if (INPUT.selector) {
          const qr = safeQuery(INPUT.selector);
          if (!qr.ok) return { matched: false, url, title, errorCode: qr.code, errorMessage: qr.message };
          return { matched: !qr.el, url, title };
        }
        if (INPUT.text) return { matched: !(document.body?.innerText || "").includes(INPUT.text), url, title };
        return { matched: true, url, title };
      case "text":
        return { matched: Boolean(INPUT.text && (document.body?.innerText || "").includes(INPUT.text)), url, title };
      case "url":
        return { matched: Boolean(INPUT.url && url.includes(INPUT.url)), url, title };
      default:
        return { matched: false, url, title };
    }
  })()`;
}

/**
 * Waits inside the page for fonts (bounded), two animation frames, and a short quiet window
 * so viewport/theme transitions finish painting before screenshots or assertions.
 */
export function buildBrowserSettleScript(settleMs: number): string {
  const clamped = Math.max(0, Math.min(5_000, Math.round(settleMs)));
  return `(async () => {
    const ms = ${clamped};
    const start = performance.now();
    const waitMs = (d) => new Promise((r) => setTimeout(r, Math.max(0, d)));
    const nextFrame = () =>
      new Promise((r) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(t);
          r();
        };
        const t = setTimeout(finish, 80);
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(finish);
        }
      });
    if (document.fonts && document.fonts.ready) {
      await Promise.race([document.fonts.ready.catch(() => {}), waitMs(Math.min(ms, 400))]);
    }
    await nextFrame();
    await nextFrame();
    const elapsed = performance.now() - start;
    if (ms > elapsed) {
      await waitMs(ms - elapsed);
    }
    return { settled: true, elapsedMs: Math.round(performance.now() - start) };
  })()`;
}

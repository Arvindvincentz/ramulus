// 100% offline, zero-CDN React/JSX artifact compiler & micro-React runtime for sandboxed iframe preview.
// SECURITY INVARIANT: The generated document enforces strict CSP (`default-src 'none'; script-src 'unsafe-inline';
// style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data:;`) and runs inside
// `sandbox="allow-scripts"` (NEVER `allow-same-origin`).

import { isReactArtifactLang, isRenderableReactFence } from "./react-fence-check.ts";

export { isReactArtifactLang, isRenderableReactFence };

export const REACT_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data:;";

const EXPR_KEYWORDS = new Set([
  "return",
  "yield",
  "await",
  "case",
  "throw",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "of",
  "new",
  "else",
  "do",
  "export",
  "default",
]);

function isIdentStart(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_" || ch === "$";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isTagNamePart(ch: string): boolean {
  return isIdentPart(ch) || ch === "-" || ch === "." || ch === ":";
}

function decodeJsxEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (full, ent: string) => {
    const low = ent.toLowerCase();
    if (low === "amp") return "&";
    if (low === "lt") return "<";
    if (low === "gt") return ">";
    if (low === "quot") return '"';
    if (low === "apos") return "'";
    if (low === "nbsp") return "\u00a0";
    if (low.startsWith("#x")) {
      const cp = Number.parseInt(low.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
    }
    if (low.startsWith("#")) {
      const cp = Number.parseInt(low.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
    }
    return full;
  });
}

/** Normalizes JSX text children matching React/Babel whitespace collapsing rules. */
function normalizeJsxText(raw: string): string {
  if (!raw.includes("\n") && !raw.includes("\r")) {
    return decodeJsxEntities(raw);
  }
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  let lastNonEmpty = -1;
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? "").trim().length > 0) lastNonEmpty = i;
  }
  if (lastNonEmpty < 0) return "";
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const isFirst = i === 0;
    const isLast = i === lines.length - 1;
    let line = (lines[i] ?? "").replace(/\t/g, " ");
    if (!isFirst) line = line.replace(/^ +/, "");
    if (!isLast) line = line.replace(/ +$/, "");
    if (line.length > 0) {
      out.push(line);
      if (i < lastNonEmpty) out.push(" ");
    }
  }
  return decodeJsxEntities(out.join(""));
}

/**
 * Strips imports, top-level TypeScript interfaces/types, hook type arguments, and simple TS annotations
 * while preserving strings, template literals, and comments verbatim.
 */
function preprocessModuleAndTypes(src: string): { code: string; rootExpr: string | null } {
  let out = src.replace(/^\uFEFF/, "");

  // 1. Strip ESM import declarations (React hooks/Fragment/createElement are provided in runtime scope).
  out = out.replace(/^[ \t]*import\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'][^"']+["']\s*;?[ \t]*$/gm, "");

  // 2. Strip top-level `interface Foo { ... }` blocks and `type Foo = ...;` aliases.
  out = stripTopLevelTypeDeclarations(out);

  // 3. Rewrite `export default` and named `export` declarations, capturing the entry component expression.
  let rootExpr: string | null = null;

  out = out.replace(/\bexport\s+default\s+(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/, (_m, name: string) => {
    rootExpr = name;
    return `function ${name}`;
  });

  if (!rootExpr) {
    out = out.replace(/\bexport\s+default\s+class\s+([A-Za-z_$][A-Za-z0-9_$]*)/, (_m, name: string) => {
      rootExpr = name;
      return `class ${name}`;
    });
  }

  if (!rootExpr) {
    out = out.replace(/\bexport\s+default\s+/, () => {
      rootExpr = "__RamulusDefaultExport__";
      return "const __RamulusDefaultExport__ = ";
    });
  }

  // Strip remaining named `export` keywords.
  out = out.replace(/(^|[;\n])[ \t]*export\s+(?=(?:const|let|var|function|async\s+function|class)\b)/g, "$1");

  // 4. Strip TypeScript hook generic arguments: `useState<number>(0)` -> `useState(0)`.
  out = stripGenericHookCalls(out);

  // 5. Strip light TypeScript annotations in variable declarations, function params/returns, and `as Type`.
  out = stripSimpleTypeAnnotations(out);
  out = stripFunctionTypeAnnotations(out);

  // 6. Infer entry component if there was no explicit `export default`.
  if (!rootExpr) {
    if (/\bfunction\s+App\s*\(|\b(?:const|let|var)\s+App\s*=/.test(out)) {
      rootExpr = "App";
    } else {
      let lastPascal: string | null = null;
      const fnMatches = out.matchAll(
        /(?:^|\n)[ \t]*(?:function\s+([A-Z][A-Za-z0-9_]*)\s*\(|(?:const|let|var)\s+([A-Z][A-Za-z0-9_]*)\s*=\s*(?:\(|[A-Za-z_$][A-Za-z0-9_$]*\s*=>|function\b))/g,
      );
      for (const m of fnMatches) {
        const name = m[1] ?? m[2];
        if (name) lastPascal = name;
      }
      rootExpr = lastPascal;
    }
  }

  // Bare JSX expression snippet (e.g. `<div>Hello</div>`).
  if (!rootExpr && /^\s*</.test(out)) {
    rootExpr = "__RamulusDefaultExport__";
    out = `const __RamulusDefaultExport__ = () => (${out.trim()});`;
  }

  return { code: out, rootExpr };
}

function skipStringOrComment(src: string, pos: number): number {
  const n = src.length;
  const ch = src[pos];
  if (ch === "'" || ch === '"') {
    let i = pos + 1;
    while (i < n) {
      if (src[i] === "\\") {
        i += 2;
        continue;
      }
      if (src[i] === ch) return i + 1;
      i++;
    }
    return n;
  }
  if (ch === "`") {
    let i = pos + 1;
    while (i < n) {
      if (src[i] === "\\") {
        i += 2;
        continue;
      }
      if (src[i] === "`") return i + 1;
      if (src[i] === "$" && src[i + 1] === "{") {
        i += 2;
        let depth = 1;
        while (i < n && depth > 0) {
          const c = src[i];
          if (c === "'" || c === '"' || c === "`" || (c === "/" && (src[i + 1] === "/" || src[i + 1] === "*"))) {
            i = skipStringOrComment(src, i);
            continue;
          }
          if (c === "{") depth++;
          else if (c === "}") depth--;
          i++;
        }
        continue;
      }
      i++;
    }
    return n;
  }
  if (ch === "/" && src[pos + 1] === "/") {
    let i = pos + 2;
    while (i < n && src[i] !== "\n") i++;
    return i;
  }
  if (ch === "/" && src[pos + 1] === "*") {
    let i = pos + 2;
    while (i < n && !(src[i] === "*" && src[i + 1] === "/")) i++;
    return Math.min(n, i + 2);
  }
  return pos;
}

function stripTopLevelTypeDeclarations(src: string): string {
  const n = src.length;
  let out = "";
  let i = 0;
  let braceDepth = 0;

  while (i < n) {
    const ch = src.charAt(i);
    if (ch === "'" || ch === '"' || ch === "`" || (ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*"))) {
      const next = skipStringOrComment(src, i);
      out += src.slice(i, next);
      i = next;
      continue;
    }
    if (braceDepth === 0) {
      const rest = src.slice(i);
      const ifaceMatch =
        /^(?:export\s+)?interface\s+[A-Za-z_$][A-Za-z0-9_$]*(?:<[^>{]*>)?(?:\s+extends\s+[^{]+)?\s*\{/.exec(rest);
      if (ifaceMatch) {
        let j = i + ifaceMatch[0].length;
        let d = 1;
        while (j < n && d > 0) {
          const c = src.charAt(j);
          if (c === "'" || c === '"' || c === "`" || (c === "/" && (src[j + 1] === "/" || src[j + 1] === "*"))) {
            j = skipStringOrComment(src, j);
            continue;
          }
          if (c === "{") d++;
          else if (c === "}") d--;
          j++;
        }
        i = j;
        continue;
      }
      const typeMatch = /^(?:export\s+)?type\s+[A-Za-z_$][A-Za-z0-9_$]*(?:<[^>]*>)?\s*=/.exec(rest);
      if (typeMatch) {
        let j = i + typeMatch[0].length;
        let d = 0;
        let paren = 0;
        let angle = 0;
        while (j < n) {
          const c = src.charAt(j);
          if (c === "'" || c === '"' || c === "`" || (c === "/" && (src[j + 1] === "/" || src[j + 1] === "*"))) {
            j = skipStringOrComment(src, j);
            continue;
          }
          if (c === "{") d++;
          else if (c === "}") {
            if (d > 0) d--;
            if (d === 0 && paren === 0 && angle === 0) {
              j++;
              if (src[j] === ";") j++;
              break;
            }
          } else if (c === "(") paren++;
          else if (c === ")") paren = Math.max(0, paren - 1);
          else if (c === "<") angle++;
          else if (c === ">") angle = Math.max(0, angle - 1);
          else if (c === ";" && d === 0 && paren === 0 && angle === 0) {
            j++;
            break;
          } else if (c === "\n" && d === 0 && paren === 0 && angle === 0) {
            const lookahead = src.slice(j + 1).trimStart();
            if (!lookahead.startsWith("|") && !lookahead.startsWith("&")) {
              j++;
              break;
            }
          }
          j++;
        }
        i = j;
        continue;
      }
    }
    if (ch === "{") braceDepth++;
    else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    out += ch;
    i++;
  }
  return out;
}

const HOOK_GENERIC_RE = /\b(useState|useRef|useMemo|useCallback|useReducer|createContext)\s*</g;

function stripGenericHookCalls(src: string): string {
  let out = "";
  let last = 0;
  for (const m of src.matchAll(HOOK_GENERIC_RE)) {
    const start = m.index ?? 0;
    if (start < last) continue;
    const angleStart = start + m[0].length - 1;
    let j = angleStart + 1;
    let depth = 1;
    while (j < src.length && depth > 0) {
      const c = src.charAt(j);
      if (c === "'" || c === '"' || c === "`") {
        j = skipStringOrComment(src, j);
        continue;
      }
      if (c === "<") depth++;
      else if (c === ">") depth--;
      else if (c === "\n" && depth > 0 && src[j - 1] === ";") break;
      j++;
    }
    if (depth === 0) {
      let k = j;
      while (k < src.length && /\s/.test(src.charAt(k))) k++;
      if (src[k] === "(") {
        out += src.slice(last, start) + m[1];
        last = j;
      }
    }
  }
  out += src.slice(last);
  return out;
}

function stripSimpleTypeAnnotations(src: string): string {
  // Strip `const Foo: React.FC<Props> =` variable type annotations and `as const` / `as SomeType` assertions
  // outside strings/comments by scanning token boundaries.
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src.charAt(i);
    if (ch === "'" || ch === '"' || ch === "`" || (ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*"))) {
      const next = skipStringOrComment(src, i);
      out += src.slice(i, next);
      i = next;
      continue;
    }
    // Strip `const/let/var name: Type =`
    const varDecl = /^(const|let|var)(\s+[A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*/.exec(src.slice(i));
    if (varDecl && (i === 0 || !isIdentPart(src.charAt(i - 1)))) {
      let j = i + varDecl[0].length;
      let angle = 0;
      let paren = 0;
      let brace = 0;
      let bracket = 0;
      while (j < n) {
        const c = src.charAt(j);
        if (c === "'" || c === '"' || c === "`") {
          j = skipStringOrComment(src, j);
          continue;
        }
        if (c === "<") angle++;
        else if (c === ">") angle = Math.max(0, angle - 1);
        else if (c === "(") paren++;
        else if (c === ")") paren = Math.max(0, paren - 1);
        else if (c === "{") brace++;
        else if (c === "}") brace = Math.max(0, brace - 1);
        else if (c === "[") bracket++;
        else if (c === "]") bracket = Math.max(0, bracket - 1);
        else if (c === "=" && src[j + 1] !== ">" && angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
          out += `${varDecl[1]}${varDecl[2]} `;
          i = j;
          break;
        } else if ((c === ";" || c === "\n") && angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
          out += src.slice(i, j);
          i = j;
          break;
        }
        j++;
      }
      if (j >= n) {
        out += src.slice(i);
        break;
      }
      continue;
    }
    // Strip ` as const` / ` as HTMLInputElement` / ` as string` / ` as number`
    const asMatch =
      /^\s+as\s+(?:const|unknown|any|string|number|boolean|never|HTMLElement|HTMLInputElement|HTMLTextAreaElement|HTMLSelectElement|HTMLButtonElement|Element|Event|MouseEvent|KeyboardEvent)(?![A-Za-z0-9_$])/.exec(
        src.slice(i),
      );
    if (asMatch) {
      i += asMatch[0].length;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function stripParamListTypes(params: string): string {
  // Inside a function or arrow parameter list, strip `: Type` annotations at parameter boundaries
  // (after identifier/optional `?` or after destructuring `}`/`]`), while preserving default values (`= expr`).
  let out = "";
  let i = 0;
  const n = params.length;
  let depthBrace = 0;
  let depthBracket = 0;
  let depthParen = 0;
  let inDefault = false;

  while (i < n) {
    const ch = params.charAt(i);
    if (ch === "'" || ch === '"' || ch === "`" || (ch === "/" && (params[i + 1] === "/" || params[i + 1] === "*"))) {
      const next = skipStringOrComment(params, i);
      out += params.slice(i, next);
      i = next;
      continue;
    }
    if (depthBrace === 0 && depthBracket === 0 && depthParen === 0) {
      if (ch === ",") {
        inDefault = false;
        out += ch;
        i++;
        continue;
      }
      if (ch === "=" && params[i + 1] !== ">") {
        inDefault = true;
        out += ch;
        i++;
        continue;
      }
      if (!inDefault && ch === "?" && params[i + 1] === ":") {
        // Optional param `foo?: Type` -> skip `?` and fall through to `:` stripping.
        i++;
        continue;
      }
      if (!inDefault && ch === ":") {
        // Skip type annotation until top-level `,`, `=`, or end of param list.
        let j = i + 1;
        let b = 0;
        let br = 0;
        let p = 0;
        let a = 0;
        while (j < n) {
          const c = params.charAt(j);
          if (c === "'" || c === '"' || c === "`" || (c === "/" && (params[j + 1] === "/" || params[j + 1] === "*"))) {
            j = skipStringOrComment(params, j);
            continue;
          }
          if (c === "{") b++;
          else if (c === "}") b = Math.max(0, b - 1);
          else if (c === "[") br++;
          else if (c === "]") br = Math.max(0, br - 1);
          else if (c === "(") p++;
          else if (c === ")") p = Math.max(0, p - 1);
          else if (c === "<") a++;
          else if (c === ">") a = Math.max(0, a - 1);
          else if ((c === "," || (c === "=" && params[j + 1] !== ">")) && b === 0 && br === 0 && p === 0 && a === 0) {
            break;
          }
          j++;
        }
        i = j;
        continue;
      }
    }
    if (ch === "{") depthBrace++;
    else if (ch === "}") depthBrace = Math.max(0, depthBrace - 1);
    else if (ch === "[") depthBracket++;
    else if (ch === "]") depthBracket = Math.max(0, depthBracket - 1);
    else if (ch === "(") depthParen++;
    else if (ch === ")") depthParen = Math.max(0, depthParen - 1);
    out += ch;
    i++;
  }
  return out;
}

function stripFunctionTypeAnnotations(src: string): string {
  // Strips `: Type` inside `function Foo(...) : Ret {` and arrow `(...) : Ret =>` lists cleanly.
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src.charAt(i);
    if (ch === "'" || ch === '"' || ch === "`" || (ch === "/" && (src[i + 1] === "/" || src[i + 1] === "*"))) {
      const next = skipStringOrComment(src, i);
      out += src.slice(i, next);
      i = next;
      continue;
    }
    if (ch === "(") {
      // Find matching `)`
      let j = i + 1;
      let p = 1;
      while (j < n && p > 0) {
        const c = src.charAt(j);
        if (c === "'" || c === '"' || c === "`" || (c === "/" && (src[j + 1] === "/" || src[j + 1] === "*"))) {
          j = skipStringOrComment(src, j);
          continue;
        }
        if (c === "(") p++;
        else if (c === ")") p--;
        j++;
      }
      if (p === 0) {
        const inner = src.slice(i + 1, j - 1);
        let k = j;
        while (k < n && /\s/.test(src.charAt(k))) k++;
        // Check optional return type annotation `: ReturnType` before `=>` or `{`
        let retEnd = k;
        let hasRetType = false;
        if (src[k] === ":") {
          let r = k + 1;
          let b = 0;
          let br = 0;
          let pr = 0;
          let a = 0;
          while (r < n) {
            const c = src.charAt(r);
            if (c === "'" || c === '"' || c === "`") {
              r = skipStringOrComment(src, r);
              continue;
            }
            if (c === "=" && src[r + 1] === ">" && b === 0 && br === 0 && pr === 0 && a === 0) {
              hasRetType = true;
              retEnd = r;
              break;
            }
            if (c === "{" && b === 0 && br === 0 && pr === 0 && a === 0) {
              // Ensure this is a function declaration `function ...(...) : Type {` rather than an object type
              const prevCtx = out.slice(-48);
              if (/\bfunction\b[^{};]*$/.test(prevCtx)) {
                hasRetType = true;
                retEnd = r;
              }
              break;
            }
            if (c === ";" || c === "\n") break;
            if (c === "{") b++;
            else if (c === "}") b = Math.max(0, b - 1);
            else if (c === "[") br++;
            else if (c === "]") br = Math.max(0, br - 1);
            else if (c === "(") pr++;
            else if (c === ")") pr = Math.max(0, pr - 1);
            else if (c === "<") a++;
            else if (c === ">") a = Math.max(0, a - 1);
            r++;
          }
        }
        const afterPos = hasRetType ? retEnd : k;
        const isArrow = src[afterPos] === "=" && src[afterPos + 1] === ">";
        const isFnDecl = src[afterPos] === "{" && /\bfunction\b[^{};]*$/.test(out.slice(-48));
        if (isArrow || isFnDecl) {
          out += `(${stripParamListTypes(inner)})`;
          if (hasRetType) {
            out += " ";
            i = retEnd;
          } else {
            i = j;
          }
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

class JsxTranspiler {
  private readonly src: string;
  private readonly len: number;
  private pos = 0;

  constructor(src: string) {
    this.src = src;
    this.len = src.length;
  }

  transpile(): string {
    return this.transformCode(null);
  }

  private peek(offset = 0): string {
    return this.src[this.pos + offset] ?? "";
  }

  private skipWsAndComments(): void {
    while (this.pos < this.len) {
      const ch = this.peek();
      if (/\s/.test(ch)) {
        this.pos++;
      } else if (ch === "/" && this.peek(1) === "/") {
        this.pos += 2;
        while (this.pos < this.len && this.peek() !== "\n") this.pos++;
      } else if (ch === "/" && this.peek(1) === "*") {
        this.pos += 2;
        while (this.pos < this.len && !(this.peek() === "*" && this.peek(1) === "/")) this.pos++;
        this.pos = Math.min(this.len, this.pos + 2);
      } else {
        break;
      }
    }
  }

  private transformCode(stopChar: "}" | null): string {
    let out = "";
    let exprAllowed = true;
    let braceDepth = 0;

    while (this.pos < this.len) {
      const ch = this.peek();

      if (stopChar === "}" && ch === "}" && braceDepth === 0) {
        return out;
      }

      // Whitespace preserves exprAllowed.
      if (/\s/.test(ch)) {
        out += ch;
        this.pos++;
        continue;
      }

      // Line comment.
      if (ch === "/" && this.peek(1) === "/") {
        const start = this.pos;
        this.pos += 2;
        while (this.pos < this.len && this.peek() !== "\n") this.pos++;
        out += this.src.slice(start, this.pos);
        continue;
      }

      // Block comment.
      if (ch === "/" && this.peek(1) === "*") {
        const start = this.pos;
        this.pos += 2;
        while (this.pos < this.len && !(this.peek() === "*" && this.peek(1) === "/")) this.pos++;
        this.pos = Math.min(this.len, this.pos + 2);
        out += this.src.slice(start, this.pos);
        continue;
      }

      // Single / double quoted string literals.
      if (ch === "'" || ch === '"') {
        const start = this.pos;
        this.pos = skipStringOrComment(this.src, start);
        out += this.src.slice(start, this.pos);
        exprAllowed = false;
        continue;
      }

      // Template literals (recursively transform `${...}` expressions).
      if (ch === "`") {
        out += this.transformTemplateLiteral();
        exprAllowed = false;
        continue;
      }

      // Regex literal when in expression position.
      if (ch === "/" && exprAllowed) {
        const start = this.pos;
        this.pos++;
        let inClass = false;
        while (this.pos < this.len) {
          const c = this.peek();
          if (c === "\\") {
            this.pos += 2;
            continue;
          }
          if (c === "[") inClass = true;
          else if (c === "]") inClass = false;
          else if (c === "/" && !inClass) {
            this.pos++;
            while (this.pos < this.len && /[a-z]/i.test(this.peek())) this.pos++;
            break;
          } else if (c === "\n") {
            break;
          }
          this.pos++;
        }
        out += this.src.slice(start, this.pos);
        exprAllowed = false;
        continue;
      }

      // JSX element or fragment when `<` occurs in expression position.
      if (ch === "<" && exprAllowed && this.looksLikeJsxStart()) {
        out += this.parseJsxElement();
        exprAllowed = false;
        continue;
      }

      // Identifiers & keywords.
      if (isIdentStart(ch)) {
        const start = this.pos;
        this.pos++;
        while (this.pos < this.len && isIdentPart(this.peek())) this.pos++;
        const word = this.src.slice(start, this.pos);
        out += word;
        exprAllowed = EXPR_KEYWORDS.has(word);
        continue;
      }

      // Numbers.
      if (ch >= "0" && ch <= "9") {
        const start = this.pos;
        this.pos++;
        while (this.pos < this.len && /[0-9a-zA-Z_.]/.test(this.peek())) this.pos++;
        out += this.src.slice(start, this.pos);
        exprAllowed = false;
        continue;
      }

      // Multi-char operators.
      if (ch === "=" && this.peek(1) === ">") {
        out += "=>";
        this.pos += 2;
        exprAllowed = true;
        continue;
      }
      if ((ch === "+" && this.peek(1) === "+") || (ch === "-" && this.peek(1) === "-")) {
        out += ch + ch;
        this.pos += 2;
        exprAllowed = false;
        continue;
      }

      if (ch === "{") {
        braceDepth++;
        out += ch;
        this.pos++;
        exprAllowed = true;
        continue;
      }
      if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        out += ch;
        this.pos++;
        exprAllowed = true;
        continue;
      }
      if (ch === ")" || ch === "]") {
        out += ch;
        this.pos++;
        exprAllowed = false;
        continue;
      }

      out += ch;
      this.pos++;
      exprAllowed = true;
    }

    return out;
  }

  private transformTemplateLiteral(): string {
    let out = "`";
    this.pos++; // skip opening `
    while (this.pos < this.len) {
      const ch = this.peek();
      if (ch === "\\") {
        out += this.src.slice(this.pos, this.pos + 2);
        this.pos += 2;
        continue;
      }
      if (ch === "`") {
        out += "`";
        this.pos++;
        return out;
      }
      if (ch === "$" && this.peek(1) === "{") {
        out += "${";
        this.pos += 2;
        out += this.transformCode("}");
        if (this.peek() === "}") {
          out += "}";
          this.pos++;
        }
        continue;
      }
      out += ch;
      this.pos++;
    }
    return out;
  }

  private looksLikeJsxStart(): boolean {
    const next = this.peek(1);
    if (next === ">") return true; // Fragment <>
    if (!isIdentStart(next)) return false;
    // Ensure it looks like a tag name followed by whitespace, `/`, or `>`.
    let j = this.pos + 2;
    while (j < this.len && isTagNamePart(this.src.charAt(j))) j++;
    const after = this.src[j] ?? "";
    return after === ">" || after === "/" || /\s/.test(after);
  }

  private parseJsxElement(): string {
    const startPos = this.pos;
    this.pos++; // consume '<'

    // Fragment: <> ... </>
    if (this.peek() === ">") {
      this.pos++; // consume '>'
      const children = this.parseJsxChildren("");
      return children.length > 0 ? `h(Fragment, null, ${children.join(", ")})` : "h(Fragment, null)";
    }

    // Parse tag name (HTML tag or Component / Member.Expr).
    const tagStart = this.pos;
    while (this.pos < this.len && isTagNamePart(this.peek())) this.pos++;
    const rawTag = this.src.slice(tagStart, this.pos);
    if (!rawTag) {
      throw new Error(`Invalid JSX tag at offset ${startPos}`);
    }
    const isComponent = /^[A-Z_$]/.test(rawTag) || rawTag.includes(".");
    const tagExpr = isComponent ? rawTag : JSON.stringify(rawTag);

    // Parse props / attributes.
    const propEntries: string[] = [];
    let selfClosing = false;

    while (this.pos < this.len) {
      this.skipWsAndComments();
      const ch = this.peek();
      if (ch === "/" && this.peek(1) === ">") {
        this.pos += 2;
        selfClosing = true;
        break;
      }
      if (ch === ">") {
        this.pos++;
        break;
      }
      // Spread attribute: `{...props}`
      if (ch === "{") {
        this.pos++;
        this.skipWsAndComments();
        if (this.src.slice(this.pos, this.pos + 3) === "...") {
          this.pos += 3;
          const expr = this.transformCode("}").trim();
          if (this.peek() !== "}") throw new Error(`Unclosed JSX spread attribute on <${rawTag}>`);
          this.pos++;
          if (expr) propEntries.push(`...(${expr})`);
          continue;
        }
        throw new Error(`Unexpected expression in JSX opening tag <${rawTag}>`);
      }

      // Attribute name.
      const attrStart = this.pos;
      while (this.pos < this.len && isTagNamePart(this.peek())) this.pos++;
      const attrName = this.src.slice(attrStart, this.pos);
      if (!attrName) {
        throw new Error(`Unexpected character "${ch}" in JSX tag <${rawTag}>`);
      }
      const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(attrName) ? attrName : JSON.stringify(attrName);

      this.skipWsAndComments();
      if (this.peek() !== "=") {
        // Boolean shorthand attribute, e.g. `<button disabled />`
        propEntries.push(`${key}: true`);
        continue;
      }

      this.pos++; // consume '='
      this.skipWsAndComments();
      const valCh = this.peek();
      if (valCh === '"' || valCh === "'") {
        const q = valCh;
        this.pos++;
        let rawVal = "";
        while (this.pos < this.len && this.peek() !== q) {
          rawVal += this.peek();
          this.pos++;
        }
        if (this.peek() === q) this.pos++;
        propEntries.push(`${key}: ${JSON.stringify(decodeJsxEntities(rawVal))}`);
      } else if (valCh === "{") {
        this.pos++;
        const expr = this.transformCode("}").trim();
        if (this.peek() !== "}") throw new Error(`Unclosed JSX attribute "{${attrName}}" on <${rawTag}>`);
        this.pos++;
        propEntries.push(`${key}: (${expr || "undefined"})`);
      } else {
        throw new Error(`Expected JSX attribute value for "${attrName}" on <${rawTag}>`);
      }
    }

    const propsExpr = propEntries.length > 0 ? `{ ${propEntries.join(", ")} }` : "null";
    if (selfClosing) {
      return `h(${tagExpr}, ${propsExpr})`;
    }

    const children = this.parseJsxChildren(rawTag);
    return children.length > 0 ? `h(${tagExpr}, ${propsExpr}, ${children.join(", ")})` : `h(${tagExpr}, ${propsExpr})`;
  }

  private parseJsxChildren(expectedTag: string): string[] {
    const children: string[] = [];

    while (this.pos < this.len) {
      const ch = this.peek();

      // Closing tag `</Tag>` or `</>`
      if (ch === "<" && this.peek(1) === "/") {
        this.pos += 2;
        this.skipWsAndComments();
        const closeStart = this.pos;
        while (this.pos < this.len && isTagNamePart(this.peek())) this.pos++;
        const closeTag = this.src.slice(closeStart, this.pos);
        this.skipWsAndComments();
        if (this.peek() !== ">") {
          throw new Error(`Expected ">" to close </${closeTag}>`);
        }
        this.pos++;
        if (closeTag !== expectedTag) {
          throw new Error(`Mismatched JSX closing tag </${closeTag}>; expected </${expectedTag}>`);
        }
        return children;
      }

      // Nested JSX element or fragment.
      if (ch === "<") {
        children.push(this.parseJsxElement());
        continue;
      }

      // JSX expression child `{expr}` (ignoring empty `{/* comment */}` containers).
      if (ch === "{") {
        this.pos++;
        const expr = this.transformCode("}").trim();
        if (this.peek() !== "}") {
          throw new Error(`Unclosed JSX expression inside <${expectedTag || "Fragment"}>`);
        }
        this.pos++;
        // Strip leading/trailing JS comments to detect comment-only `{/* note */}` blocks.
        const stripped = expr
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/\/\/[^\n]*/g, "")
          .trim();
        if (stripped.length > 0) {
          children.push(`(${expr})`);
        }
        continue;
      }

      // JSX text node up to next `<` or `{`.
      const textStart = this.pos;
      while (this.pos < this.len && this.peek() !== "<" && this.peek() !== "{") {
        this.pos++;
      }
      const normalized = normalizeJsxText(this.src.slice(textStart, this.pos));
      if (normalized.length > 0) {
        children.push(JSON.stringify(normalized));
      }
    }

    throw new Error(`Unclosed JSX element <${expectedTag || "Fragment"}>`);
  }
}

export interface CompiledReactArtifact {
  code: string;
  rootExpr: string;
}

/** Compiles a React/JSX/TSX artifact source into plain ES2020 JS calling `h(...)` & `Fragment`. */
export function compileReactArtifact(source: string): CompiledReactArtifact {
  const { code: preprocessed, rootExpr } = preprocessModuleAndTypes(source);
  const transpiler = new JsxTranspiler(preprocessed);
  const compiled = transpiler.transpile();
  if (!rootExpr) {
    throw new Error("No default export or component found (export default function App() { ... })");
  }
  return { code: compiled, rootExpr };
}

/** Transpiles an inline GenUI JSX/TSX `<script>` body into plain JS without requiring a default export. */
export function transpileGenuiJsxScript(source: string): string {
  const { code: preprocessed } = preprocessModuleAndTypes(source);
  return new JsxTranspiler(preprocessed).transpile();
}

/**
 * Self-contained micro-React runtime (zero external dependencies):
 * Supports `createElement` (`h`), `Fragment`, `useState`, `useReducer`, `useEffect`, `useLayoutEffect`,
 * `useMemo`, `useCallback`, `useRef`, `useId`, `createContext`, `useContext`, `createRoot`,
 * DOM reconciliation preserving input focus/selection, inline style objects, SVG namespace, and event handlers.
 */
export const MICRO_REACT_RUNTIME_JS = `
(function (global) {
  var SVG_NS = "http://www.w3.org/2000/svg";
  var UNITLESS_CSS = {
    animationIterationCount: 1, columnCount: 1, flex: 1, flexGrow: 1, flexShrink: 1,
    fontWeight: 1, gridColumn: 1, gridRow: 1, lineHeight: 1, opacity: 1, order: 1,
    orphans: 1, scale: 1, widows: 1, zIndex: 1, zoom: 1
  };
  var Fragment = Symbol.for("ramulus.react.fragment");

  function flattenChildren(list, out) {
    for (var i = 0; i < list.length; i++) {
      var c = list[i];
      if (c === null || c === undefined || typeof c === "boolean") continue;
      if (Array.isArray(c)) {
        flattenChildren(c, out);
      } else if (typeof c === "object" && c && c.$$vnode) {
        out.push(c);
      } else {
        out.push({ $$vnode: true, type: "#text", props: { nodeValue: String(c) }, key: null });
      }
    }
    return out;
  }

  function createElement(type, props) {
    var rawChildren = [];
    for (var i = 2; i < arguments.length; i++) rawChildren.push(arguments[i]);
    var nextProps = props ? Object.assign({}, props) : {};
    if (rawChildren.length > 0) {
      nextProps.children = flattenChildren(rawChildren, []);
    } else if (nextProps.children !== undefined) {
      nextProps.children = flattenChildren(Array.isArray(nextProps.children) ? nextProps.children : [nextProps.children], []);
    } else {
      nextProps.children = [];
    }
    var key = nextProps.key !== undefined ? nextProps.key : null;
    delete nextProps.key;
    return { $$vnode: true, type: type, props: nextProps, key: key };
  }

  var activeInstance = null;
  var hookCursor = 0;
  var activeRoot = null;
  var pendingEffects = [];
  var idCounter = 0;

  function ensureHookSlot() {
    if (!activeInstance) throw new Error("Hooks can only be called inside a component");
    var idx = hookCursor++;
    return { inst: activeInstance, idx: idx };
  }

  function depsChanged(prev, next) {
    if (!prev || !next || prev.length !== next.length) return true;
    for (var i = 0; i < prev.length; i++) {
      if (!Object.is(prev[i], next[i])) return true;
    }
    return false;
  }

  function useState(initial) {
    var slot = ensureHookSlot();
    var hooks = slot.inst.hooks;
    if (!(slot.idx in hooks)) {
      hooks[slot.idx] = { value: typeof initial === "function" ? initial() : initial };
    }
    var cell = hooks[slot.idx];
    var root = slot.inst.root;
    var setter = cell.setter;
    if (!setter) {
      setter = function (next) {
        var val = typeof next === "function" ? next(cell.value) : next;
        if (!Object.is(cell.value, val)) {
          cell.value = val;
          root.schedule();
        }
      };
      cell.setter = setter;
    }
    return [cell.value, setter];
  }

  function useReducer(reducer, initialArg, init) {
    var slot = ensureHookSlot();
    var hooks = slot.inst.hooks;
    if (!(slot.idx in hooks)) {
      hooks[slot.idx] = { value: typeof init === "function" ? init(initialArg) : initialArg };
    }
    var cell = hooks[slot.idx];
    var root = slot.inst.root;
    if (!cell.dispatch) {
      cell.dispatch = function (action) {
        var next = reducer(cell.value, action);
        if (!Object.is(cell.value, next)) {
          cell.value = next;
          root.schedule();
        }
      };
    }
    return [cell.value, cell.dispatch];
  }

  function useEffect(fn, deps) {
    var slot = ensureHookSlot();
    var hooks = slot.inst.hooks;
    var prev = hooks[slot.idx];
    if (!prev || deps === undefined || depsChanged(prev.deps, deps)) {
      var entry = prev || { kind: "effect", cleanup: null, deps: undefined };
      entry.deps = deps;
      entry.fn = fn;
      hooks[slot.idx] = entry;
      pendingEffects.push(entry);
    }
  }

  function useMemo(fn, deps) {
    var slot = ensureHookSlot();
    var hooks = slot.inst.hooks;
    var prev = hooks[slot.idx];
    if (!prev || deps === undefined || depsChanged(prev.deps, deps)) {
      var val = fn();
      hooks[slot.idx] = { deps: deps, value: val };
      return val;
    }
    return prev.value;
  }

  function useCallback(fn, deps) {
    return useMemo(function () { return fn; }, deps);
  }

  function useRef(initial) {
    var slot = ensureHookSlot();
    var hooks = slot.inst.hooks;
    if (!(slot.idx in hooks)) {
      hooks[slot.idx] = { current: initial };
    }
    return hooks[slot.idx];
  }

  function useId() {
    var ref = useRef(null);
    if (!ref.current) ref.current = "r-" + (++idCounter);
    return ref.current;
  }

  function createContext(defaultValue) {
    var ctx = { _value: defaultValue };
    ctx.Provider = function (props) {
      var prev = ctx._value;
      ctx._value = props.value;
      try {
        return createElement(Fragment, null, props.children);
      } finally {
        ctx._value = prev;
      }
    };
    return ctx;
  }

  function useContext(ctx) {
    return ctx ? ctx._value : undefined;
  }

  function setStyle(el, style) {
    if (!style || typeof style !== "object") {
      el.removeAttribute("style");
      return;
    }
    el.removeAttribute("style");
    var keys = Object.keys(style);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var v = style[k];
      if (v === null || v === undefined || v === false) continue;
      if (k.startsWith("--")) {
        el.style.setProperty(k, String(v));
      } else {
        var val = typeof v === "number" && !UNITLESS_CSS[k] ? v + "px" : String(v);
        el.style[k] = val;
      }
    }
  }

  function eventSpecFor(propName, el) {
    var raw = propName.slice(2);
    var capture = false;
    if (raw.length > 7 && raw.slice(-7) === "Capture") {
      capture = true;
      raw = raw.slice(0, -7);
    }
    var lower = raw.toLowerCase();
    if (lower === "doubleclick") return { type: "dblclick", capture: capture };
    if (lower === "change") {
      var tag = el.tagName;
      if (tag === "TEXTAREA") return { type: "input", capture: capture };
      if (tag === "INPUT" && el.type !== "checkbox" && el.type !== "radio" && el.type !== "file") {
        return { type: "input", capture: capture };
      }
    }
    return { type: lower, capture: capture };
  }

  function applyProps(el, prevProps, nextProps, isSvg) {
    var listeners = el.__ramListeners || (el.__ramListeners = {});
    prevProps = prevProps || {};
    nextProps = nextProps || {};

    var prevKeys = Object.keys(prevProps);
    for (var i = 0; i < prevKeys.length; i++) {
      var pk = prevKeys[i];
      if (pk === "children" || pk === "ref") continue;
      if (pk in nextProps) continue;
      if (pk.startsWith("on") && pk.length > 2) {
        var prevRec = listeners[pk];
        if (prevRec) {
          el.removeEventListener(prevRec.type, prevRec.fn, prevRec.capture);
          delete listeners[pk];
        }
      } else if (pk === "style") {
        el.removeAttribute("style");
      } else if (pk === "className" || pk === "class") {
        if (isSvg) el.removeAttribute("class");
        else el.className = "";
      } else if (pk === "htmlFor") {
        el.removeAttribute("for");
      } else if (pk in el && !isSvg && !pk.includes("-")) {
        try { el[pk] = ""; } catch (_) { el.removeAttribute(pk); }
      } else {
        el.removeAttribute(pk);
      }
    }

    // Apply structural input/range constraints (type, min, max, step) BEFORE value/checked/events
    // so <input onChange={...} type="checkbox"> and <input value={500} min={0} max={1000} type="range"> work regardless of prop order.
    var PRIORITY_ATTRS = ["type", "min", "max", "step"];
    for (var p = 0; p < PRIORITY_ATTRS.length; p++) {
      var prk = PRIORITY_ATTRS[p];
      if (!(prk in nextProps)) continue;
      var prv = nextProps[prk];
      if (prv === null || prv === undefined || prv === false) el.removeAttribute(prk);
      else if (prv === true) el.setAttribute(prk, "");
      else el.setAttribute(prk, String(prv));
    }

    var nextKeys = Object.keys(nextProps);
    for (var j = 0; j < nextKeys.length; j++) {
      var k = nextKeys[j];
      var val = nextProps[k];
      if (k === "children" || k === "type" || k === "min" || k === "max" || k === "step") continue;
      if (k === "ref") {
        if (typeof val === "function") val(el);
        else if (val && typeof val === "object") val.current = el;
        continue;
      }
      if (k.startsWith("on") && k.length > 2) {
        var spec = eventSpecFor(k, el);
        var curRec = listeners[k];
        if (!curRec || curRec.fn !== val || curRec.type !== spec.type || curRec.capture !== spec.capture) {
          if (curRec) el.removeEventListener(curRec.type, curRec.fn, curRec.capture);
          if (typeof val === "function") {
            el.addEventListener(spec.type, val, spec.capture);
            listeners[k] = { type: spec.type, fn: val, capture: spec.capture };
          } else {
            delete listeners[k];
          }
        }
        continue;
      }
      if (k === "style") {
        setStyle(el, val);
        continue;
      }
      if (k === "className" || k === "class") {
        var cls = val ? String(val) : "";
        if (isSvg) el.setAttribute("class", cls);
        else el.className = cls;
        continue;
      }
      if (k === "htmlFor") {
        if (val == null || val === false) el.removeAttribute("for");
        else el.setAttribute("for", String(val));
        continue;
      }
      if (k === "value" || k === "checked" || k === "selected" || k === "disabled" || k === "readOnly") {
        var coerced = k === "value" ? (val == null ? "" : String(val)) : Boolean(val);
        if (el[k] !== coerced) el[k] = coerced;
        if (k === "disabled" || k === "readOnly") {
          if (coerced) el.setAttribute(k.toLowerCase(), "");
          else el.removeAttribute(k.toLowerCase());
        }
        continue;
      }
      if (val === null || val === undefined || val === false) {
        el.removeAttribute(k);
      } else if (val === true) {
        el.setAttribute(k, "");
      } else {
        el.setAttribute(k, String(val));
      }
    }
  }

  function cleanupInstance(inst) {
    if (!inst) return;
    if (inst.hooks) {
      for (var i = 0; i < inst.hooks.length; i++) {
        var h = inst.hooks[i];
        if (h && h.kind === "effect" && typeof h.cleanup === "function") {
          try { h.cleanup(); } catch (_) {}
          h.cleanup = null;
        }
      }
    }
    if (inst.childInst) cleanupInstance(inst.childInst);
    if (inst.children) {
      for (var j = 0; j < inst.children.length; j++) cleanupInstance(inst.children[j]);
    }
  }

  function collectDomNodes(inst, out) {
    if (!inst) return out;
    if (inst.dom) {
      out.push(inst.dom);
    } else if (inst.childInst) {
      collectDomNodes(inst.childInst, out);
    } else if (inst.children) {
      for (var i = 0; i < inst.children.length; i++) collectDomNodes(inst.children[i], out);
    }
    return out;
  }

  function removeInstanceDom(inst) {
    var nodes = collectDomNodes(inst, []);
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].parentNode) nodes[i].parentNode.removeChild(nodes[i]);
    }
  }

  function reconcile(parentDom, prevInst, vnode, root, isSvg, anchor) {
    if (vnode === null || vnode === undefined || typeof vnode === "boolean") {
      if (prevInst) {
        cleanupInstance(prevInst);
        removeInstanceDom(prevInst);
      }
      return null;
    }

    if (typeof vnode !== "object" || !vnode.$$vnode) {
      vnode = { $$vnode: true, type: "#text", props: { nodeValue: String(vnode) }, key: null };
    }

    // Text node
    if (vnode.type === "#text") {
      if (prevInst && prevInst.type === "#text" && prevInst.dom) {
        if (prevInst.dom.nodeValue !== vnode.props.nodeValue) {
          prevInst.dom.nodeValue = vnode.props.nodeValue;
        }
        return prevInst;
      }
      if (prevInst) {
        cleanupInstance(prevInst);
        removeInstanceDom(prevInst);
      }
      var tn = parentDom.ownerDocument.createTextNode(vnode.props.nodeValue);
      parentDom.insertBefore(tn, anchor || null);
      return { type: "#text", dom: tn, key: vnode.key };
    }

    // Fragment
    if (vnode.type === Fragment) {
      var prevList = prevInst && prevInst.type === Fragment ? prevInst.children : [];
      if (prevInst && prevInst.type !== Fragment) {
        cleanupInstance(prevInst);
        removeInstanceDom(prevInst);
      }
      var nextChildren = reconcileChildren(parentDom, prevList, vnode.props.children || [], root, isSvg, anchor);
      return { type: Fragment, children: nextChildren, key: vnode.key };
    }

    // Function component
    if (typeof vnode.type === "function") {
      var sameFn = prevInst && prevInst.type === vnode.type && prevInst.key === vnode.key;
      var inst = sameFn
        ? prevInst
        : { type: vnode.type, key: vnode.key, hooks: [], root: root, childInst: null };
      if (!sameFn && prevInst) {
        cleanupInstance(prevInst);
        removeInstanceDom(prevInst);
      }
      var prevActive = activeInstance;
      var prevCursor = hookCursor;
      activeInstance = inst;
      hookCursor = 0;
      var rendered;
      try {
        rendered = vnode.type(vnode.props || {});
      } finally {
        activeInstance = prevActive;
        hookCursor = prevCursor;
      }
      if (Array.isArray(rendered)) {
        rendered = createElement(Fragment, null, rendered);
      }
      inst.childInst = reconcile(parentDom, inst.childInst, rendered, root, isSvg, anchor);
      return inst;
    }

    // Host DOM element
    var nextSvg = isSvg || vnode.type === "svg";
    var sameEl = prevInst && prevInst.type === vnode.type && prevInst.key === vnode.key && prevInst.dom;
    var el;
    var prevProps = null;
    var prevDomChildren = [];
    if (sameEl) {
      el = prevInst.dom;
      prevProps = prevInst.props;
      prevDomChildren = prevInst.children || [];
    } else {
      if (prevInst) {
        cleanupInstance(prevInst);
        removeInstanceDom(prevInst);
      }
      var doc = parentDom.ownerDocument;
      el = nextSvg ? doc.createElementNS(SVG_NS, vnode.type) : doc.createElement(vnode.type);
      parentDom.insertBefore(el, anchor || null);
    }

    applyProps(el, prevProps, vnode.props, nextSvg);
    var childInstances = reconcileChildren(el, prevDomChildren, vnode.props.children || [], root, nextSvg, null);
    if (el.tagName === "SELECT" && vnode.props && vnode.props.value !== undefined && vnode.props.value !== null) {
      var selectVal = String(vnode.props.value);
      if (el.value !== selectVal) el.value = selectVal;
    }
    return { type: vnode.type, key: vnode.key, dom: el, props: vnode.props, children: childInstances };
  }

  function reconcileChildren(parentDom, prevList, nextVnodes, root, isSvg, tailAnchor) {
    var nextInsts = [];
    var matchedPrev = new Set();
    var prevByKey = new Map();
    for (var i = 0; i < prevList.length; i++) {
      var pi = prevList[i];
      if (pi && pi.key !== null && pi.key !== undefined) {
        prevByKey.set(pi.key, pi);
      }
    }

    for (var j = 0; j < nextVnodes.length; j++) {
      var vn = nextVnodes[j];
      var match = null;
      if (vn && vn.key !== null && vn.key !== undefined && prevByKey.has(vn.key)) {
        match = prevByKey.get(vn.key);
        matchedPrev.add(match);
      } else if (prevList[j] && (prevList[j].key === null || prevList[j].key === undefined) && !matchedPrev.has(prevList[j])) {
        match = prevList[j];
        matchedPrev.add(match);
      }
      var inst = reconcile(parentDom, match, vn, root, isSvg, tailAnchor);
      if (inst) nextInsts.push(inst);
    }

    for (var k = 0; k < prevList.length; k++) {
      if (prevList[k] && !matchedPrev.has(prevList[k])) {
        cleanupInstance(prevList[k]);
        removeInstanceDom(prevList[k]);
      }
    }

    // Ensure DOM order matches nextInsts without unnecessarily moving unchanged elements (preserves input focus).
    var desiredNodes = [];
    for (var m = 0; m < nextInsts.length; m++) collectDomNodes(nextInsts[m], desiredNodes);
    var refNode = tailAnchor || null;
    for (var r = desiredNodes.length - 1; r >= 0; r--) {
      var node = desiredNodes[r];
      if (node.parentNode !== parentDom || node.nextSibling !== refNode) {
        parentDom.insertBefore(node, refNode);
      }
      refNode = node;
    }

    return nextInsts;
  }

  function flushEffects() {
    var batch = pendingEffects.slice();
    pendingEffects.length = 0;
    for (var i = 0; i < batch.length; i++) {
      var eff = batch[i];
      if (typeof eff.cleanup === "function") {
        try { eff.cleanup(); } catch (_) {}
        eff.cleanup = null;
      }
      if (typeof eff.fn === "function") {
        var res = eff.fn();
        if (typeof res === "function") eff.cleanup = res;
      }
    }
  }

  function createRoot(container, onError) {
    var rootInst = null;
    var lastVnode = null;
    var scheduled = false;

    var root = {
      schedule: function () {
        if (scheduled) return;
        scheduled = true;
        Promise.resolve().then(function () {
          scheduled = false;
          if (lastVnode) root.render(lastVnode);
        });
      },
      render: function (vnode) {
        lastVnode = vnode;
        activeRoot = root;
        try {
          rootInst = reconcile(container, rootInst, vnode, root, false, null);
          flushEffects();
        } catch (err) {
          if (typeof onError === "function") onError(err);
          else throw err;
        }
      },
      unmount: function () {
        if (rootInst) {
          cleanupInstance(rootInst);
          removeInstanceDom(rootInst);
          rootInst = null;
        }
        lastVnode = null;
      }
    };
    return root;
  }

  var ReactObj = {
    createElement: createElement,
    Fragment: Fragment,
    useState: useState,
    useReducer: useReducer,
    useEffect: useEffect,
    useLayoutEffect: useEffect,
    useMemo: useMemo,
    useCallback: useCallback,
    useRef: useRef,
    useId: useId,
    createContext: createContext,
    useContext: useContext
  };

  global.React = ReactObj;
  global.h = createElement;
  global.createElement = createElement;
  global.Fragment = Fragment;
  global.useState = useState;
  global.useReducer = useReducer;
  global.useEffect = useEffect;
  global.useLayoutEffect = useEffect;
  global.useMemo = useMemo;
  global.useCallback = useCallback;
  global.useRef = useRef;
  global.useId = useId;
  global.createContext = createContext;
  global.useContext = useContext;
  global.createRoot = createRoot;
  global.ReactDOM = { createRoot: createRoot };
})(window);
`;

function escapeInlineScript(js: string): string {
  return js.replace(/<\/(script)/gi, "<\\/$1");
}

function serializeInlineScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function escapeHtmlText(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

export interface ReactSandboxDocOptions {
  nonce: string;
  dark: boolean;
  /** Localized error template containing `__MESSAGE__` placeholder (from `t("artifact.reactError", { message: "__MESSAGE__" })`). */
  errorTemplate?: string | undefined;
}

/**
 * Builds a complete, 100% offline, strict-CSP sandboxed HTML document that compiles and runs a
 * React/JSX/TSX component with interactive hooks and graceful runtime error reporting.
 */
export function buildReactSandboxDoc(source: string, opts: ReactSandboxDocOptions): string {
  const { nonce, dark } = opts;
  const errorTemplate = opts.errorTemplate ?? "Couldn't render React preview: __MESSAGE__";
  const bg = dark ? "#1c221e" : "#ffffff";
  const fg = dark ? "#e9eee9" : "#1b1b18";
  const muted = dark ? "#aeb9b0" : "#646d66";
  const border = dark ? "#3b453e" : "#dce2db";
  const card = dark ? "#242a26" : "#f7f8f5";
  const errBg = dark ? "#382222" : "#fdf1f0";
  const errFg = dark ? "#f3a8a8" : "#9c3333";
  const scheme = dark ? "dark" : "light";

  const heightBridge = `<script>(function(){var n=${serializeInlineScriptJson(nonce)},last=0,raf=0,ratchet=0,prevVh=window.innerHeight;document.addEventListener("submit",function(ev){ev.preventDefault();});window.addEventListener("message",function(ev){if(ev.source!==parent)return;var d=ev.data;if(d&&d.__ramulusHtmlMeasure&&d.nonce===n){last=0;sched();}});function measure(){var b=document.body;if(!b)return 0;var h=b.scrollHeight;var vh=window.innerHeight;if(vh>prevVh&&h>last&&h-vh>0&&h-vh<=48){ratchet++;if(ratchet>=3)return last;}else if(h<=vh){ratchet=0;}prevVh=vh;return Math.min(Math.max(Math.ceil(h),80),2800);}function post(){raf=0;var h=measure();if(!h||Math.abs(h-last)<=2)return;last=h;parent.postMessage({__ramulusHtmlHeight:true,nonce:n,height:h},"*");}function sched(){if(!raf)raf=requestAnimationFrame(post);}window.addEventListener("load",sched);if(typeof ResizeObserver!=="undefined"&&document.body){new ResizeObserver(sched).observe(document.body);}setTimeout(sched,60);})();</script>`;

  const fontSans =
    (typeof document !== "undefined"
      ? getComputedStyle(document.documentElement).getPropertyValue("--font-sans").trim()
      : "") || '-apple-system,BlinkMacSystemFont,system-ui,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif';
  const preamble = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${REACT_SANDBOX_CSP}"><style>:where(html){margin:0;padding:0;}:where(body){margin:0;padding:14px;box-sizing:border-box;font-family:${fontSans};font-size:14px;line-height:1.5;color-scheme:${scheme};background:${bg};color:${fg};}:where(*){box-sizing:border-box;}:where(button,input,select,textarea){font:inherit;color:inherit;}:where(button){cursor:pointer;}:where(input,textarea,select){border:1px solid ${border};background:${card};border-radius:10px;padding:6px 10px;}.ram-react-err{padding:12px 14px;border-radius:14px;background:${errBg};color:${errFg};border:1px solid color-mix(in srgb,${errFg} 30%,transparent);font-size:13px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere;}.ram-react-err-sub{margin-top:4px;font-size:12px;color:${muted};}</style>`;

  let compiled: CompiledReactArtifact;
  try {
    compiled = compileReactArtifact(source);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const formatted = errorTemplate.replace("__MESSAGE__", msg);
    return `${preamble}<div id="root"><div class="ram-react-err" role="alert">${escapeHtmlText(formatted)}</div></div>${heightBridge}`;
  }

  const runner = `(function(){
var rootEl = document.getElementById("root");
var errTpl = ${serializeInlineScriptJson(errorTemplate)};
function showError(err) {
  var msg = err && err.message ? err.message : String(err);
  var box = document.createElement("div");
  box.className = "ram-react-err";
  box.setAttribute("role", "alert");
  box.textContent = errTpl.replace("__MESSAGE__", msg);
  rootEl.textContent = "";
  rootEl.appendChild(box);
}
window.addEventListener("error", function(ev){ showError(ev.error || ev.message || "Runtime error"); });
try {
${compiled.code}
var __RootComp__ = (typeof ${compiled.rootExpr} !== "undefined") ? ${compiled.rootExpr} : null;
if (!__RootComp__) throw new Error("Component ${compiled.rootExpr} is undefined");
var __root__ = createRoot(rootEl, showError);
var __vnode__ = typeof __RootComp__ === "function" ? createElement(__RootComp__, null) : __RootComp__;
__root__.render(__vnode__);
} catch (err) {
  showError(err);
}
})();`;

  return `${preamble}<div id="root"></div><script>${escapeInlineScript(MICRO_REACT_RUNTIME_JS)}</script><script>${escapeInlineScript(runner)}</script>${heightBridge}`;
}

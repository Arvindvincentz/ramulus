import { describe, expect, it } from "vitest";
import { classifyCodexCommand } from "./codex-commands.ts";

describe("classifyCodexCommand", () => {
  const cwd = "/repo";

  describe("structured commandActions", () => {
    it("maps single read action with normalized path and optional sed line hint", () => {
      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "sed -n '10,40p' /repo/packages/agents/src/codex.ts",
            cwd,
            commandActions: [
              {
                type: "read",
                command: "sed -n '10,40p' packages/agents/src/codex.ts",
                name: "codex.ts",
                path: "/repo/packages/agents/src/codex.ts",
              },
            ],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "Read packages/agents/src/codex.ts",
        locations: [{ path: "packages/agents/src/codex.ts", line: 10 }],
      });
    });

    it("resolves relative action paths against item.cwd and marks out-of-workspace paths external", () => {
      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "cat src/codex.ts",
            cwd: "/repo/packages/agents",
            commandActions: [{ type: "read", command: "cat src/codex.ts", name: "codex.ts", path: "src/codex.ts" }],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "Read packages/agents/src/codex.ts",
        locations: [{ path: "packages/agents/src/codex.ts", line: null }],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "cat /etc/hosts",
            cwd,
            commandActions: [{ type: "read", command: "cat /etc/hosts", name: "hosts", path: "/etc/hosts" }],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "Read /etc/hosts",
        locations: [{ path: "/etc/hosts", line: null, external: true }],
      });
    });

    it("summarizes multiple read actions concisely and deduplicates paths", () => {
      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "cat a.ts b.ts",
            cwd,
            commandActions: [
              { type: "read", command: "cat a.ts", name: "a.ts", path: "/repo/a.ts" },
              { type: "read", command: "cat b.ts", name: "b.ts", path: "/repo/b.ts" },
            ],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "Read a.ts, b.ts",
        locations: [
          { path: "a.ts", line: null },
          { path: "b.ts", line: null },
        ],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "cat a.ts b.ts c.ts",
            cwd,
            commandActions: [
              { type: "read", command: "cat a.ts", name: "a.ts", path: "/repo/a.ts" },
              { type: "read", command: "cat b.ts", name: "b.ts", path: "/repo/b.ts" },
              { type: "read", command: "cat c.ts", name: "c.ts", path: "/repo/c.ts" },
              { type: "read", command: "cat a.ts", name: "a.ts", path: "/repo/a.ts" },
            ],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "Read 3 files",
        locations: [
          { path: "a.ts", line: null },
          { path: "b.ts", line: null },
          { path: "c.ts", line: null },
        ],
      });
    });

    it("maps camelCase listFiles and defensive snake_case list_files actions", () => {
      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "ls src",
            cwd,
            commandActions: [{ type: "listFiles", command: "ls src", path: "/repo/src" }],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "List src",
        locations: [{ path: "src", line: null }],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "ls",
            cwd,
            commandActions: [{ type: "list_files", command: "ls", path: null }],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "List files",
        locations: [],
      });
    });

    it("maps search actions and mixed search+read actions to toolKind search", () => {
      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "rg toolDetails packages/agents",
            cwd,
            commandActions: [
              {
                type: "search",
                command: "rg toolDetails packages/agents",
                query: "toolDetails",
                path: "/repo/packages/agents",
              },
            ],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "search",
        title: "Search toolDetails in packages/agents",
        locations: [{ path: "packages/agents", line: null }],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "rg foo && cat bar.ts",
            cwd,
            commandActions: [
              { type: "search", command: "rg foo", query: "foo", path: null },
              { type: "read", command: "cat bar.ts", name: "bar.ts", path: "/repo/bar.ts" },
            ],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "search",
        title: "Search foo in bar.ts",
        locations: [{ path: "bar.ts", line: null }],
      });
    });

    it("keeps mixed known + unknown actions as execute", () => {
      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "cat a.ts && custom-tool",
            cwd,
            commandActions: [
              { type: "read", command: "cat a.ts", name: "a.ts", path: "/repo/a.ts" },
              { type: "unknown", command: "custom-tool" },
            ],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "execute",
        title: "cat a.ts && custom-tool",
        locations: [],
      });
    });

    it("falls through to conservative shell classifier when commandActions contains only unknown actions", () => {
      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "/bin/zsh -lc \"sed -n '246,270p' packages/agents/src/codex.ts\"",
            cwd,
            commandActions: [
              { type: "unknown", command: "/bin/zsh -lc \"sed -n '246,270p' packages/agents/src/codex.ts\"" },
            ],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "Read packages/agents/src/codex.ts",
        locations: [{ path: "packages/agents/src/codex.ts", line: 246 }],
      });
    });
  });

  describe("conservative read-only shell classifier", () => {
    it("classifies file readers, pipelines, shell wrappers, set/export/cd prefixes, and line hints", () => {
      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command:
              "/bin/zsh -lc \"set -euo pipefail; export LC_ALL=C; cd packages/agents && nl -ba src/codex.ts | sed -n '246,270p'\"",
            cwd,
            commandActions: [],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "Read packages/agents/src/codex.ts",
        locations: [{ path: "packages/agents/src/codex.ts", line: 246 }],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "tail -n +120 src/app.ts | head -n 40",
            cwd,
            commandActions: [],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "Read src/app.ts",
        locations: [{ path: "src/app.ts", line: 120 }],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "bat -r 15:45 src/codex.ts",
            cwd,
            commandActions: [],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "Read src/codex.ts",
        locations: [{ path: "src/codex.ts", line: 15 }],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "wc -l src/a.ts src/b.ts",
            cwd,
            commandActions: [],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "Read src/a.ts, src/b.ts",
        locations: [
          { path: "src/a.ts", line: null },
          { path: "src/b.ts", line: null },
        ],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "stat package.json && file dist/index.js",
            cwd,
            commandActions: [],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "Read package.json, dist/index.js",
        locations: [
          { path: "package.json", line: null },
          { path: "dist/index.js", line: null },
        ],
      });
    });

    it("classifies ls, tree, and safe find commands accurately", () => {
      expect(classifyCodexCommand({ type: "commandExecution", command: "ls", cwd, commandActions: [] }, cwd)).toEqual({
        toolKind: "read",
        title: "List files",
        locations: [],
      });

      expect(
        classifyCodexCommand(
          { type: "commandExecution", command: "cd packages/agents && ls -la", cwd, commandActions: [] },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "List packages/agents",
        locations: [{ path: "packages/agents", line: null }],
      });

      expect(
        classifyCodexCommand(
          { type: "commandExecution", command: "tree -L 2 packages/agents", cwd, commandActions: [] },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "List packages/agents",
        locations: [{ path: "packages/agents", line: null }],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "find packages/agents -maxdepth 2 -type f 2>/dev/null",
            cwd,
            commandActions: [],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "List packages/agents",
        locations: [{ path: "packages/agents", line: null }],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "find packages/agents -name '*.test.ts' 2>/dev/null | sort | head -n 20",
            cwd,
            commandActions: [],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "search",
        title: "Search *.test.ts in packages/agents",
        locations: [{ path: "packages/agents", line: null }],
      });
    });

    it("classifies rg, grep, ag, and git grep as search while handling quoted metacharacters", () => {
      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "/usr/bin/env bash -lc 'rg -nC3 \"foo > bar\" packages/agents/src || true'",
            cwd,
            commandActions: [],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "search",
        title: "Search foo > bar in packages/agents/src",
        locations: [{ path: "packages/agents/src", line: null }],
      });

      expect(
        classifyCodexCommand(
          { type: "commandExecution", command: "rg --files packages/agents", cwd, commandActions: [] },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "List packages/agents",
        locations: [{ path: "packages/agents", line: null }],
      });

      expect(
        classifyCodexCommand(
          { type: "commandExecution", command: "rg --files -g '*.ts' packages/agents", cwd, commandActions: [] },
          cwd,
        ),
      ).toEqual({
        toolKind: "search",
        title: "Search *.ts in packages/agents",
        locations: [{ path: "packages/agents", line: null }],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "git -C packages/agents grep -n toolDetails -- src",
            cwd,
            commandActions: [],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "search",
        title: "Search toolDetails in packages/agents/src",
        locations: [{ path: "packages/agents/src", line: null }],
      });

      expect(
        classifyCodexCommand(
          { type: "commandExecution", command: "cat src/a.ts | grep -n pattern", cwd, commandActions: [] },
          cwd,
        ),
      ).toEqual({
        toolKind: "search",
        title: "Search pattern in src/a.ts",
        locations: [{ path: "src/a.ts", line: null }],
      });
    });

    it("unwraps array shell wrappers, preserves non-wrapper argv boundaries, and strips file:// URIs", () => {
      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: ["/bin/zsh", "-lc", "cat src/a.ts"],
            cwd: "file:///repo",
            parsed_cmd: [{ type: "unknown", cmd: "cat src/a.ts" }],
          },
          "file:///repo",
        ),
      ).toEqual({
        toolKind: "read",
        title: "Read src/a.ts",
        locations: [{ path: "src/a.ts", line: null }],
      });

      // Fallback title for non-read-only wrapped array command uses unwrapped script.
      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: ["/bin/zsh", "-lc", "git status -s"],
            cwd: "file:///repo",
            parsed_cmd: [{ type: "unknown", cmd: "git status -s" }],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "execute",
        title: "git status -s",
        locations: [],
      });

      // Non-wrapper argv preserves spaces and shell metacharacters safely.
      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: ["rg", "-n", "foo > bar", "src/my file.ts"],
            cwd,
            commandActions: [],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "search",
        title: "Search foo > bar in src/my file.ts",
        locations: [{ path: "src/my file.ts", line: null }],
      });

      // Strips file:// and file: URIs (with percent-encoding) from cwd and action paths.
      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: ["/bin/zsh", "-lc", "sed -n '1,240p' src/alpha.ts && rg -n --hidden 'MAGIC_TOKEN' src/"],
            cwd: "file:///repo",
            parsed_cmd: [
              { type: "read", cmd: "sed -n '1,240p' src/alpha.ts", name: "alpha.ts", path: "src/alpha.ts" },
              { type: "search", cmd: "rg -n --hidden MAGIC_TOKEN src/", query: "MAGIC_TOKEN", path: "src" },
            ],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "search",
        title: "Search MAGIC_TOKEN in src/alpha.ts, src",
        locations: [
          { path: "src/alpha.ts", line: 1 },
          { path: "src", line: null },
        ],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "cat /Volumes/External/My\\ Dir/spec.md",
            cwd: "file:///repo",
            commandActions: [
              { type: "read", command: "cat spec.md", path: "file:///Volumes/External/My%20Dir/spec.md" },
              { type: "read", command: "cat notes.md", path: "file:/Volumes/External/notes.md" },
            ],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "Read /Volumes/External/My Dir/spec.md, /Volumes/External/notes.md",
        locations: [
          { path: "/Volumes/External/My Dir/spec.md", line: null, external: true },
          { path: "/Volumes/External/notes.md", line: null, external: true },
        ],
      });
    });

    it(`classifies pure $VAR / \${VAR} read-only arguments and harmless echo/printf separators in read chains`, () => {
      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: ["/bin/zsh", "-lc", 'cat "$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"'],
            cwd: "file:///repo",
            parsed_cmd: [{ type: "unknown", cmd: 'cat "$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md"' }],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "Read $RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md",
        locations: [{ path: "$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md", line: null, external: true }],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: `sed -n '1,50p' "\${RAMULUS_SKILLS_DIR}/ramulus-env/SKILL.md"`,
            cwd,
            commandActions: [],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: `Read \${RAMULUS_SKILLS_DIR}/ramulus-env/SKILL.md`,
        locations: [{ path: `\${RAMULUS_SKILLS_DIR}/ramulus-env/SKILL.md`, line: 1, external: true }],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: "cat \"$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md\" && printf '\\n--- SOUL ---\\n' && cat SOUL.md",
            cwd,
            commandActions: [],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "Read $RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md, SOUL.md",
        locations: [
          { path: "$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md", line: null, external: true },
          { path: "SOUL.md", line: null },
        ],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: 'echo "=== HEADER ===" && rg -n "viewport" "$RAMULUS_SKILLS_DIR" || echo "(none)"',
            cwd,
            commandActions: [],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "search",
        title: "Search viewport in $RAMULUS_SKILLS_DIR",
        locations: [{ path: "$RAMULUS_SKILLS_DIR", line: null, external: true }],
      });

      expect(
        classifyCodexCommand(
          {
            type: "commandExecution",
            command: 'find "$RAMULUS_SKILLS_DIR" -maxdepth 2 -type f',
            cwd,
            commandActions: [],
          },
          cwd,
        ),
      ).toEqual({
        toolKind: "read",
        title: "List $RAMULUS_SKILLS_DIR",
        locations: [{ path: "$RAMULUS_SKILLS_DIR", line: null, external: true }],
      });
    });

    it.each([
      // Redirections and file writes
      "cat a.ts > b.ts",
      "cat a.ts >> b.ts",
      "cat a.ts >| b.ts",
      "cat a.ts 1>/dev/null",
      "cat a.ts 2>err.log",
      "cat a.ts &>/dev/null",
      "cat < a.ts",
      "cat <<EOF\nhello\nEOF",
      "cat a.ts | tee out.txt",
      "cat a.ts | sort -o a.ts",
      "cat a.ts | sort --compress-program=sh",
      "cat a.ts | uniq a.ts b.ts",
      "tree -o out.txt",
      "tree -ao out.txt",
      // Dangerous flags on read-like commands
      "sed -i '' 's/a/b/g' a.ts",
      "sed -i.bak 's/a/b/' a.ts",
      "sed 's/a/b/g' a.ts",
      "sed -n '1w evil.txt' a.ts",
      "sed -n '1e id' a.ts",
      "find . -name '*.tmp' -delete",
      "find . -exec rm {} +",
      "find . -execdir rm {} +",
      "find . -fprint out.txt",
      "rg --pre evil.sh foo src",
      "tail -f app.log",
      "tail -F app.log",
      "tail --follow app.log",
      "git -c core.pager=evil grep foo",
      "git grep -O vim foo",
      // Command / variable / process substitution & subshells & backgrounding
      "cat $(echo a.ts)",
      "cat $((1 + 1))",
      "cat `echo a.ts`",
      "cat <(echo hi)",
      "cat $'a.ts'",
      'cat "$1"',
      'cat "$@"',
      'cat "$*"',
      `cat "\${FILE:-a.ts}"`,
      `cat "\${FILE:=a.ts}"`,
      `cat "\${FILE?missing}"`,
      '"$RAMULUS_CLI_BIN" agent list',
      '"$RAMULUS_CLI_BIN" context --json',
      'cat "$RAMULUS_SKILLS_DIR/ramulus-env/SKILL.md" && "$RAMULUS_CLI_BIN" context --json',
      '/bin/zsh -lc "$SCRIPT"',
      '$SHELL -lc "cat a.ts"',
      "cat a.ts &",
      "(cat a.ts)",
      // Standalone echo/printf or unsafe echo/printf usage
      "echo hi",
      "printf '\\n--- SOUL ---\\n'",
      "echo a && printf b",
      "echo hi > out.txt && cat a.ts",
      "printf -v FOO bar && cat a.ts",
      "echo hi | grep hi",
      // Mutating / runtime / network / git commands
      "rm -rf build",
      "mv a.ts b.ts",
      "cp a.ts b.ts",
      "mkdir -p tmp",
      "touch new.ts",
      "chmod +x script.sh",
      "chown root file",
      "perl -i -pe 's/a/b/' a.ts",
      "python3 -c 'print(1)'",
      "node -e 'console.log(1)'",
      "pnpm test",
      "npm run build",
      "cargo check",
      "curl https://example.com",
      "wget https://example.com",
      "apply_patch",
      'eval "cat a.ts"',
      "cat a.ts | xargs rm",
      "cat a.ts | awk '{print $1}'",
      "git status",
      "git diff",
      "git log -n 5",
      "git show HEAD",
      "git branch",
      "git commit -m test",
      "git add .",
      "git push",
      "git checkout main",
      "git reset --hard",
      "git apply patch.diff",
      "git stash",
      "git merge main",
      "git rebase main",
      // Wrapper bypasses, relative executables, and setup-only commands
      '/bin/zsh -lc "cat a.ts > b.ts"',
      '/bin/zsh -lc "cat a.ts" && rm b.ts',
      '/bin/zsh -lc "cat a.ts" > out.txt',
      "./cat a.ts",
      "/tmp/cat a.ts",
      "cd packages/agents",
      "set -euo pipefail",
      "export FOO=bar",
      "true",
    ])("never misclassifies non-read-only command %j", (command) => {
      expect(classifyCodexCommand({ type: "commandExecution", command, cwd, commandActions: [] }, cwd)).toEqual({
        toolKind: "execute",
        title: command,
        locations: [],
      });
    });
  });
});

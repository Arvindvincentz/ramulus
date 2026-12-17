import type { CommandDef, FamilyDef } from "./registry.ts";

// Resolve the public paths once, when generating the script. Tab never queries the Host.
export function completionScript(shell: string, families: FamilyDef[], commands: CommandDef[]) {
  const groups = new Map<string, Set<string>>();
  const add = (path: string, candidates: string[]) => {
    const words = groups.get(path) ?? new Set<string>();
    for (const candidate of candidates) if (/^[a-zA-Z0-9_-]+$/.test(candidate)) words.add(candidate);
    groups.set(path, words);
  };
  add("", ["help", "--help", "--version"]);
  for (const family of families) {
    for (const name of [family.name, ...(family.aliases ?? [])]) {
      add("", [name]);
      for (const c of commands.filter((c) => c.family === family.name)) {
        for (const sub of [c.subcommand, ...(c.aliases ?? [])]) {
          let path = name;
          for (const part of sub.split(" ").filter(Boolean)) {
            add(path, [part]);
            path += ` ${part}`;
          }
          add(path, ["--help", "--json", "--full", "--host", "--quiet", ...(c.view ? ["--output-version"] : [])]);
          for (const flag of c.flags ?? []) {
            for (const f of [flag.name, ...(flag.aliases ?? [])]) {
              add(path, [`--${f}`]);
              if (flag.choices) add(`${path} --${f}`, [...flag.choices]);
            }
          }
        }
      }
    }
  }
  const cases = [...groups].map(([path, words]) => [path, [...words].join(" ")] as const);
  if (shell === "fish") {
    return [
      "function __ramulus_candidates",
      "  set -l words (commandline -opc)",
      "  set -e words[1]",
      "  set -l path_key ''",
      "  if test (count $words) -gt 0",
      "    set path_key (string join ' ' -- $words)",
      "  end",
      '  switch "$path_key"',
      ...cases.map(([path, words]) => `    case '${path}'\n      printf '%s\\n' ${words}`),
      "  end",
      "end",
      "complete -c ramulus -f -a '(__ramulus_candidates)'",
      "",
    ].join("\n");
  }
  const zsh = shell === "zsh";
  const lines = [
    ...(zsh ? ["#compdef ramulus"] : []),
    "_ramulus_completions() {",
    "  local path_key='' candidates='' i",
    zsh
      ? `  for ((i=2; i<CURRENT; i++)); do path_key="\${path_key:+$path_key }\${words[i]}"; done`
      : `  for ((i=1; i<COMP_CWORD; i++)); do path_key="\${path_key:+$path_key }\${COMP_WORDS[i]}"; done`,
    '  case "$path_key" in',
    ...cases.map(([path, words]) => `    '${path}') candidates='${words}' ;;`),
    "  esac",
    zsh ? `  compadd -- \${=candidates}` : `  COMPREPLY=($(compgen -W "$candidates" -- "\${COMP_WORDS[COMP_CWORD]}"))`,
    "}",
    zsh ? "compdef _ramulus_completions ramulus" : "complete -F _ramulus_completions ramulus",
    "",
  ];
  return lines.join("\n");
}

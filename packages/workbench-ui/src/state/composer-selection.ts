export interface ComposerSelection {
  from: number;
  to: number;
}

const selections = new Map<string, ComposerSelection>();

export function composerSelection(target: string) {
  return selections.get(target);
}

export function rememberSelection(target: string, selection?: ComposerSelection) {
  if (selection) selections.set(target, { from: selection.from, to: selection.to });
  else selections.delete(target);
}

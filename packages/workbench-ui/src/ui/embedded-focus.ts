// Pointer events inside an embedded page stay in its document. Chromium blurs
// the parent window on entry, and Electron can also focus the webview element.
export function watchEmbeddedFocus(enter: (page: Element) => void): () => void {
  const onBlur = () => {
    const page = document.activeElement;
    if (page?.matches("iframe, webview")) enter(page);
  };
  const onFocus = (event: FocusEvent) => {
    if (event.target instanceof Element && event.target.matches("webview")) enter(event.target);
  };
  window.addEventListener("blur", onBlur);
  document.addEventListener("focus", onFocus, true);
  return () => {
    window.removeEventListener("blur", onBlur);
    document.removeEventListener("focus", onFocus, true);
  };
}

/** Prepare complete text only for Obsidian's print copy or browser printing. */
export function renderAlignmentPrint(screen: HTMLElement, text: () => string): () => void {
  screen.classList.add("molbio-print-screen");
  const paper = screen.ownerDocument.createElement("pre");
  paper.className = "molbio-alignment-print";
  screen.after(paper);
  const prepare = (): void => {
    try { paper.textContent = text(); }
    catch (error) { paper.textContent = String(error); }
  };
  if (screen.closest(".print")) prepare();
  const view = screen.ownerDocument.defaultView;
  view?.addEventListener("beforeprint", prepare);
  return () => view?.removeEventListener("beforeprint", prepare);
}

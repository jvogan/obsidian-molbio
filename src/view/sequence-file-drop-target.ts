import type { Component } from "obsidian";

/**
 * Accept desktop file drops on `host`: mark it `is-drag-over` while files
 * hover, and hand the dropped files to `onFiles`. Pass a Component for
 * persistent hosts or null for a DOM subtree replaced on each render.
 */
export function registerSequenceFileDrop(
  owner: Pick<Component, "registerDomEvent"> | null,
  host: HTMLElement,
  onFiles: (files: FileList) => void,
  acceptsFiles: () => boolean = () => true,
): () => void {
  const stop: Array<() => void> = [];
  const listen = <K extends keyof HTMLElementEventMap>(type: K, handler: (event: HTMLElementEventMap[K]) => void): void => {
    if (owner) owner.registerDomEvent(host, type, handler);
    else host.addEventListener(type, handler);
    stop.push(() => host.removeEventListener(type, handler));
  };
  // Drag-over reference counter: dragenter/dragleave fire for every child.
  let dragOverDepth = 0;
  listen("dragover", (ev) => {
    if (!ev.defaultPrevented && acceptsFiles() && ev.dataTransfer?.types.includes("Files")) {
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "copy";
    }
  });

  listen("dragenter", (ev) => {
    if (!acceptsFiles() || !ev.dataTransfer?.types.includes("Files")) return;
    dragOverDepth++;
    host.addClass("is-drag-over");
  });

  listen("dragleave", () => {
    if (--dragOverDepth <= 0) {
      dragOverDepth = 0;
      host.removeClass("is-drag-over");
    }
  });

  listen("drop", (ev) => {
    // Gate on Files type so internal Obsidian drags
    // (e.g. dragging notes between panes) aren't swallowed by us.
    if (!ev.dataTransfer?.types.includes("Files")) return;
    host.removeClass("is-drag-over");
    dragOverDepth = 0;
    if (ev.defaultPrevented || !acceptsFiles()) return;
    const files = ev.dataTransfer.files;
    if (files.length === 0) return;
    ev.preventDefault();
    ev.stopPropagation();
    onFiles(files);
  });
  return () => {
    for (const dispose of stop) dispose();
    host.removeClass("is-drag-over");
  };
}

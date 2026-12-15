import type { Component, MarkdownPostProcessorContext, MarkdownRenderChild } from "obsidian";

/** Reading view can keep a section mounted across plugin reloads. Release
 * its listeners when either the section or the plugin goes away first. */
export function trackMarkdownChildren(owner: Pick<Component, "register">) {
  const mounted = new Set<MarkdownRenderChild>();
  owner.register(() => {
    for (const child of mounted) child.unload();
    mounted.clear();
  });
  return (ctx: MarkdownPostProcessorContext, child: MarkdownRenderChild) => {
    mounted.add(child);
    child.register(() => mounted.delete(child));
    ctx.addChild(child);
  };
}

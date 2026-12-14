const SVG_NS = "http://www.w3.org/2000/svg";
let nextLabelId = 0;
const labelGroups = new WeakMap<SVGElement, SVGDefsElement>();
const labels = new WeakMap<SVGElement, SVGDescElement>();

/**
 * Name an SVG target without Obsidian's HTML-only aria-label hover tooltip.
 * Referenced descriptions live in defs so visible text, geometry, and custom
 * map hover cards are unchanged. The name travels with exported SVG markup.
 */
export function setSvgAccessibleLabel(
  element: SVGElement,
  label: string,
  labelHost: SVGElement,
): void {
  let group = labelGroups.get(labelHost);
  if (!group) {
    group = labelHost.ownerDocument.createElementNS(SVG_NS, "defs");
    group.setAttribute("data-molbio-svg-labels", "true");
    labelHost.appendChild(group);
    labelGroups.set(labelHost, group);
  }
  let description = labels.get(element);
  if (!description) {
    description = labelHost.ownerDocument.createElementNS(SVG_NS, "desc");
    do {
      description.id = `molbio-svg-label-${++nextLabelId}`;
    } while (labelHost.ownerDocument.getElementById(description.id));
    group.appendChild(description);
    labels.set(element, description);
  }
  description.textContent = label;
  element.setAttribute("aria-labelledby", description.id);
  element.removeAttribute("aria-label");
}

/** Release the name when a duplicate map glyph stops owning keyboard focus. */
export function clearSvgAccessibleLabel(element: SVGElement): void {
  const description = labels.get(element);
  if (description && element.getAttribute("aria-labelledby") === description.id) {
    element.removeAttribute("aria-labelledby");
  }
  description?.remove();
  labels.delete(element);
  element.removeAttribute("aria-label");
}

/**
 * Number a detached export's ids in document order, including all references.
 * Live maps keep their page-unique ids; repeated saves of the same artwork
 * must not depend on how many maps have been rendered in this session.
 */
export function canonicalizeSvgExportIds(svg: SVGSVGElement): void {
  const elements: Element[] = [svg, ...Array.from(svg.querySelectorAll("*"))];
  const ids = new Map<string, string>();
  for (const element of elements) {
    const id = element.getAttribute("id");
    if (id) ids.set(id, `molbio-export-${ids.size + 1}`);
  }
  const idRefs = /^(?:aria-labelledby|aria-describedby|aria-controls|aria-owns|aria-flowto|aria-activedescendant|aria-details|aria-errormessage)$/;
  const rewriteUrls = (value: string) => value.replace(/url\(\s*(['"]?)#([^)'"\s]+)\1\s*\)/g,
    (match, quote: string, id: string) => ids.has(id) ? `url(${quote}#${ids.get(id)}${quote})` : match);
  for (const element of elements) {
    for (const attr of Array.from(element.attributes)) {
      let value = attr.value;
      if (attr.name === "id") value = ids.get(value) ?? value;
      else if (idRefs.test(attr.name)) value = value.replace(/\S+/g, id => ids.get(id) ?? id);
      else if (attr.localName === "href" && value.startsWith("#")) value = `#${ids.get(value.slice(1)) ?? value.slice(1)}`;
      else value = rewriteUrls(value);
      if (value !== attr.value) attr.value = value;
    }
    if (element.localName === "style" && element.textContent) element.textContent = rewriteUrls(element.textContent);
  }
}

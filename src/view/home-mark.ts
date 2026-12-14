/** The MolBio mark uses the active theme's foreground and accent. */
export function renderHomeMark(parent: HTMLElement): void {
  const doc = parent.ownerDocument;
  const ns = "http://www.w3.org/2000/svg";
  const mark = doc.createElementNS(ns, "svg");
  mark.setAttribute("viewBox", "0 0 96 96");
  mark.setAttribute("aria-hidden", "true");
  mark.setAttribute("class", "molbio-home-mark");
  const arcs = [
    "M40.177,7.753A41 41 0 0 1 88.55,41.94L91.715,41.467L84.261,51.172L76.187,43.787L79.649,43.27A32 32 0 0 0 41.894,16.588Z",
    "M87.949,57.223A41 41 0 0 1 46.212,88.961L46.072,92.158L37.967,82.99L46.757,76.473L46.604,79.97A32 32 0 0 0 79.18,55.198Z",
    "M31.324,85.455A41 41 0 0 1 10.401,31.651L7.466,30.375L18.93,26.094L21.864,36.636L18.654,35.24A32 32 0 0 0 34.984,77.233Z",
    "M22.191,22.191A36.5 36.5 0 0 1 36.117,13.489",
    "M33 36.5 44.5 48 33 59.5M51 59.5H65",
  ];
  for (const [index, d] of arcs.entries()) {
    const path = doc.createElementNS(ns, "path");
    path.setAttribute("d", d);
    if (index >= 3) {
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", index === 3 ? "currentColor" : "var(--text-normal)");
      path.setAttribute("stroke-width", index === 3 ? "9" : "6.9");
      if (index === 4) {
        path.setAttribute("stroke-linecap", "round");
        path.setAttribute("stroke-linejoin", "round");
      }
    } else {
      path.setAttribute("fill", "currentColor");
      path.setAttribute("fill-opacity", ["1", "0.75", "0.92"][index]);
    }
    mark.appendChild(path);
  }
  parent.appendChild(mark);
}

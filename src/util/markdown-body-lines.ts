type Container = { kind: "quote"; callout: boolean } | { kind: "list"; indent: number };
type Block = "markdown" | "code" | "html" | "frontmatter";
type MarkdownBodyLine = { text: string; content: string; contained: boolean; containers: readonly Container[]; start: number; end: number; active: boolean; fenceStart?: string; block: Block; blockCloser?: string };
type Leaf = { kind: "paragraph"; references?: string } | { kind: "fence"; marker: string } | { kind: "indent"; blanks: number[] } | { kind: "html"; end: RegExp | null; closer?: string };

/** Tabs affect structural columns only; tabs within scientist text stay literal. */
function expandPrefixTabs(line: string): string {
  if (!line.includes("\t")) return line;
  let column = 0;
  return line.replace(/^[ \t]*(?:>[ \t]*|(?:[-+*]|\d{1,9}[.)])[ \t]+)*/, prefix =>
    prefix.replace(/./g, character => {
      const width = character === "\t" ? 4 - column % 4 : 1;
      column += width;
      return character === "\t" ? " ".repeat(width) : character;
    }));
}

// CommonMark 0.31.2 §4.6: types 1–5 end on a delimiter, 6–7 on a blank.
const HTML_BLOCK_TAG = /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t]|\/?>|$)/i;
const HTML_COMPLETE_TAG = /^<([A-Za-z][A-Za-z0-9-]*)(?:[ \t]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t]*=[ \t]*(?:[^ \t\r\n"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>[ \t]*$|^<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>[ \t]*$/;
function htmlStart(content: string, paragraph: boolean): { kind: "html"; end: RegExp | null; closer?: string } | null {
  if (!/^ {0,3}</.test(content)) return null;
  const text = content.replace(/^ {0,3}/, "");
  const raw = text.match(/^<(script|pre|style|textarea)(?:[ \t>]|$)/i);
  if (raw) return { kind: "html", end: /<\/(?:script|pre|style|textarea)>/i, closer: `</${raw[1].toLowerCase()}>` };
  if (text.startsWith("<!--")) return { kind: "html", end: /-->/, closer: "-->" };
  if (text.startsWith("<?")) return { kind: "html", end: /\?>/, closer: "?>" };
  if (/^<![A-Za-z]/.test(text)) return { kind: "html", end: />/, closer: ">" };
  if (text.startsWith("<![CDATA[")) return { kind: "html", end: /\]\]>/, closer: "]]>" };
  if (HTML_BLOCK_TAG.test(text) || !paragraph && HTML_COMPLETE_TAG.test(text) && !/^<(?:script|pre|style|textarea)(?:[ \t/>]|$)/i.test(text)) return { kind: "html", end: null };
  return null;
}
const blank = (content: string) => /^[ \t]*$/.test(content);
const thematic = (content: string) => /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(content);

/** Resolve only the paragraph property needed by setext (§4.7, ex. 216).
 * Definitions have no visible block; an underline after definitions alone is
 * paragraph text. Inline link resolution is deliberately left to the renderer.
 */
function onlyReferences(text: string): boolean {
  let cursor = 0;
  const spaces = (at: number) => { while (text[at] === " " || text[at] === "\t") at++; return at; };
  const whitespace = (at: number) => { at = spaces(at); return text[at] === "\n" ? spaces(at + 1) : at; };
  const lineEnd = (at: number) => { at = spaces(at); return at === text.length ? at : text[at] === "\n" ? at + 1 : -1; };
  while (cursor < text.length) {
    let at = spaces(cursor);
    if (text[at++] !== "[") return false;
    const label = at;
    while (at < text.length && text[at] !== "]") {
      if (text[at] === "[") return false;
      if (text[at] === "\\") at++;
      at++;
    }
    const name = text.slice(label, at);
    if (text[at++] !== "]" || text[at++] !== ":" || [...name].length > 999 || !/[^ \t\n]/.test(name)) return false;
    at = whitespace(at);
    if (text[at] === "<") {
      at++;
      while (at < text.length && text[at] !== ">") {
        if (text[at] === "<" || text[at] === "\n") return false;
        if (text[at] === "\\" && at + 1 < text.length && /[!-/:-@\[-`{-~]/.test(text[at + 1])) at++;
        at++;
      }
      if (text[at++] !== ">") return false;
    } else {
      const start = at;
      let depth = 0;
      while (at < text.length && text.charCodeAt(at) > 32 && text[at] !== "\x7f") {
        if (text[at] === "\\" && at + 1 < text.length && /[!-/:-@\[-`{-~]/.test(text[at + 1])) at++;
        else if (text[at] === "(") depth++;
        else if (text[at] === ")" && --depth < 0) break;
        at++;
      }
      if (at === start || depth !== 0) return false;
    }
    const destinationEnd = at;
    const titleStart = whitespace(at);
    const opener = text[titleStart];
    const closer = opener === "(" ? ")" : opener;
    let end = -1;
    if (titleStart > at && (opener === "\"" || opener === "'" || opener === "(")) {
      at = titleStart + 1;
      while (at < text.length && text[at] !== closer) {
        if (opener === "(" && text[at] === "(") break;
        if (text[at] === "\\" && at + 1 < text.length && /[!-/:-@\[-`{-~]/.test(text[at + 1])) at++;
        at++;
      }
      if (text[at] === closer) end = lineEnd(at + 1);
    }
    if (end < 0) end = lineEnd(destinationEnd);
    if (end <= cursor) return false;
    cursor = end;
  }
  return true;
}

/**
 * CommonMark phase 1 (Appendix / §3.2), without inline rendering or a full AST.
 * Keep the open container path and leaf separately: test continuations first,
 * look for block starts next, and only then close unmatched ancestors unless
 * this is lazy paragraph text. List wrappers have no continuation condition;
 * their item/content columns are the containers callers need for ownership.
 * Frontmatter and quote/callout activity are product policy, applied separately.
 */
export function markdownBodyLines(body: string, options: { includeQuotedFences?: boolean; frontmatterEnd?: number } = {}): MarkdownBodyLine[] {
  const lines: MarkdownBodyLine[] = [];
  const frontmatterEnd = options.frontmatterEnd ?? body.match(/^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/)?.[0].length
    ?? (/^\uFEFF?---[ \t]*\r?\n/.test(body) ? body.length : 0);
  let containers: Container[] = [];
  let leaf: Leaf | null = null;
  const emptyItems = new WeakSet<Container>();
  for (const match of body.matchAll(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g)) {
    const text = match[0].replace(/(?:\r\n|\r|\n)$/, "");
    let content = expandPrefixTabs(match.index === 0 ? text.replace(/^\uFEFF/, "") : text);
    let block: Block = "markdown";
    let fenceStart: string | undefined;
    let current: Container[] = [];
    if (match.index! < frontmatterEnd) block = "frontmatter";
    else {
      // 1. Match the open ancestors in order, retaining the unmatched path
      // until phase 3 decides whether this is a lazy paragraph continuation.
      for (const parent of containers) {
        if (parent.kind === "quote") {
          const quote = content.match(/^ {0,3}> ?/);
          if (!quote) break;
          content = content.slice(quote[0].length);
        } else {
          const spaces = content.match(/^ */)![0].length;
          if (blank(content) ? emptyItems.has(parent) : spaces < parent.indent) break;
          content = content.slice(Math.min(spaces, parent.indent));
        }
        current.push(parent);
      }
      const matched = current.length === containers.length;
      let continued = false;
      if (matched && leaf?.kind === "fence") {
        block = "code";
        const close = content.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        if (close && close[1][0] === leaf.marker[0] && close[1].length >= leaf.marker.length) leaf = null;
        continued = true;
      } else if (matched && leaf?.kind === "html" && (leaf.end || !blank(content))) {
        block = "html";
        if (leaf.end?.test(content)) leaf = null;
        continued = true;
      } else if (matched && leaf?.kind === "indent" && (blank(content) || /^ {4}/.test(content))) {
        // Trailing blank lines do not belong to indented code. Commit pending
        // blanks only when another nonblank indented line continues the block.
        if (blank(content)) leaf.blanks.push(lines.length);
        else {
          block = "code";
          for (const index of leaf.blanks) { lines[index].block = "code"; lines[index].active = false; }
          leaf.blanks = [];
        }
        continued = true;
      }
      if (!continued) {
        // Widen the loop-carried leaf before narrowing its paragraph state.
        const previous: Leaf | null = leaf as Leaf | null;
        const oldParagraph: boolean = previous?.kind === "paragraph";
        let paragraph: boolean = matched && oldParagraph;
        let started = false;
        let terminal = false;
        // 2. Open new containers and leaf blocks. Indentation is relative to
        // each matched container, with tabs already expanded at source columns.
        for (;;) {
          const indented = /^ {4}/.test(content);
          const quote = !indented && content.match(/^ {0,3}> ?/);
          const fence: RegExpMatchArray | null = indented ? null : content.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
          const html: ReturnType<typeof htmlStart> = indented ? null : htmlStart(content, paragraph);
          const setext = paragraph && /^ {0,3}(?:=+|-+)[ \t]*$/.test(content);
          if (quote) {
            current.push({ kind: "quote", callout: false });
            content = content.slice(quote[0].length);
          } else if (setext && previous?.kind === "paragraph" && previous.references !== undefined && onlyReferences(previous.references)) {
            leaf = { kind: "paragraph" };
            started = true;
            terminal = true;
            break;
          } else if (!indented && /^ {0,3}#{1,6}(?:[ \t]|$)/.test(content) || setext || thematic(content)) {
            leaf = null;
            started = true;
            terminal = true;
            break;
          } else if (fence && (fence[1][0] !== "`" || !fence[2].includes("`"))) {
            leaf = { kind: "fence", marker: fence[1] };
            block = "code";
            fenceStart = fence[2].trim();
            started = true;
            terminal = true;
            break;
          } else if (html) {
            leaf = html.end?.test(content) ? null : html;
            block = "html";
            started = true;
            terminal = true;
            break;
          } else {
            const list = !indented && content.match(/^( {0,3})([-+*]|\d{1,9}[.)])( +|$)/);
            const empty = list && blank(content.slice(list[0].length));
            if (!list || paragraph && (empty || /^\d/.test(list[2]) && Number(list[2].slice(0, -1)) !== 1)) break;
            const padding = empty || list[3].length > 4 ? 1 : list[3].length;
            const indent = list[1].length + list[2].length + padding;
            const item: Container = { kind: "list", indent };
            if (empty) emptyItems.add(item);
            current.push(item);
            content = content.slice(indent);
          }
          started = true;
          paragraph = false;
          leaf = null;
        }
        // 3. Incorporate the remainder. An indented line cannot interrupt a
        // paragraph, including a lazy paragraph in unmatched containers.
        if (!started && oldParagraph && !blank(content)) current = containers;
        if (!terminal) {
          if (blank(content)) leaf = null;
          else if (/^ {4}/.test(content) && (!oldParagraph || started)) { block = "code"; leaf = { kind: "indent", blanks: [] }; }
          else {
            const part: string = content.replace(/^ */, "");
            const references: string | undefined = !started && previous?.kind === "paragraph"
              ? previous.references === undefined ? undefined : previous.references + "\n" + part
              : part.startsWith("[") ? part : undefined;
            leaf = { kind: "paragraph", ...(references !== undefined ? { references } : {}) };
          }
        }
      }
      containers = current;
      if (!blank(content)) for (const parent of containers) emptyItems.delete(parent);
    }
    const last = current.at(-1);
    // Callouts opt quotes into live content; the Markdown paragraph state is
    // independent, so a callout title does not make ordered 2 interrupt prose.
    if (block === "markdown" && last?.kind === "quote" && /^ {0,3}\[![^\]]+\]/.test(content)) last.callout = true;
    const example = current.some(parent => parent.kind === "quote" && !parent.callout) && !options.includeQuotedFences;
    const active = block === "markdown" && !example;
    // A fence in an ordinary quote still affects structure, but only callers
    // opting into quoted fences may use it as an owned/generated block.
    lines.push({ text, content: block === "frontmatter" ? text : content, contained: current.length > 0, containers: current,
      start: match.index!, end: match.index! + match[0].length, active, block,
      ...(fenceStart !== undefined && !example ? { fenceStart } : {}) });
  }
  // Appending Markdown after an unclosed top-level literal block needs its
  // delimiter first. Nested blocks instead end when their container ends.
  const closer = !containers.length && (leaf?.kind === "fence" ? leaf.marker : leaf?.kind === "html" ? leaf.closer : undefined);
  if (closer && lines.length) lines[lines.length - 1].blockCloser = closer;
  return lines;
}

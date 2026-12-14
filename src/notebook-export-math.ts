import { fencedCodeRanges, indentedCodeRanges } from "../addons/gbrain/src/genbank-archive-privacy.mjs";
import type * as Yaml from "yaml";
// @ts-expect-error yaml's browser entry ships no declaration file. Tests
// import this module directly, so it names the file, as yaml-browser does.
import { isAlias as browserIsAlias, isMap as browserIsMap, isScalar as browserIsScalar, isSeq as browserIsSeq, parseDocument as browserParseDocument, visit as browserVisit } from "../node_modules/yaml/browser/index.js";

// Keep named bindings so the bundle can omit YAML's unused namespace exports.
const isAlias: typeof Yaml.isAlias = browserIsAlias;
const isMap: typeof Yaml.isMap = browserIsMap;
const isScalar: typeof Yaml.isScalar = browserIsScalar;
const isSeq: typeof Yaml.isSeq = browserIsSeq;
const parseDocument: typeof Yaml.parseDocument = browserParseDocument;
const visitYaml: typeof Yaml.visit = browserVisit;

/** Sender-controlled TeX is data until every token has passed this allowlist. */
const MATH_COMMANDS = new Set((`
alpha beta gamma delta epsilon varepsilon zeta eta theta vartheta iota kappa varkappa lambda mu nu xi omicron pi varpi rho varrho sigma varsigma tau upsilon phi varphi chi psi omega
Gamma Delta Theta Lambda Xi Pi Sigma Upsilon Phi Psi Omega
frac sqrt sum int ln log exp
mathrm text left right
hat widehat bar overline underline vec dot ddot tilde widetilde acute grave breve check
cdot times pm mp approx sim simeq cong equiv ne neq le leq ge geq lt gt
in notin ni subset supset subseteq supseteq cup cap emptyset forall exists
to rightarrow leftarrow leftrightarrow Rightarrow Leftarrow Leftrightarrow mapsto
infty partial nabla degree circ prime perp parallel propto
sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh min max lim prod oint
`).trim().split(/\s+/));
const CONTROL_SYMBOLS = new Set([",", ";", ":", "!", " ", "{", "}", "_", "|", "/"]);
const SIUNITX_COMMANDS = new Set(["SI", "si"]);
/** The allowlist itself, read-only, for checks that the Lua filter copies it. */
export const PANDOC_MATH_ALLOWLIST: { commands: ReadonlySet<string>; controlSymbols: ReadonlySet<string>; siunitxCommands: ReadonlySet<string> } = {
  commands: MATH_COMMANDS, controlSymbols: CONTROL_SYMBOLS, siunitxCommands: SIUNITX_COMMANDS,
};
// TeX's ^^ preprocessing happens before tokenization, even after a backslash.
const UNSAFE_MATH_TEXT = /[~%$`&#\u0000-\u0008\u000b-\u001f\u007f]|\^\^/;

export function isAllowedPandocMath(source: string, siunitxLoaded = false): boolean {
  // Check the entire span, including arguments of \text and other macros.
  if (!source.trim() || UNSAFE_MATH_TEXT.test(source)) return false;
  let depth = 0;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === "\\") {
      // LuaLaTeX reads every Unicode letter and mark into the control word.
      const command = /^[\p{L}\p{M}]+/u.exec(source.slice(i + 1))?.[0];
      if (command) {
        if (!MATH_COMMANDS.has(command) && !(siunitxLoaded && SIUNITX_COMMANDS.has(command))) return false;
        i += command.length;
      } else {
        if (!CONTROL_SYMBOLS.has(source[i + 1])) return false;
        i++;
      }
    } else if (char === "{") depth++;
    else if (char === "}" && --depth < 0) return false;
  }
  return depth === 0;
}

/** A Lua string literal: printable ASCII as is, every other byte escaped.
 * A percent sign is escaped too, so the file holds no percent escape. */
function luaString(text: string): string {
  return `"${[...new TextEncoder().encode(text)].map(byte => byte >= 0x20 && byte < 0x7f && byte !== 0x22 && byte !== 0x25 && byte !== 0x5c
    ? String.fromCharCode(byte) : `\\${String(byte).padStart(3, "0")}`).join("")}"`;
}

/** The allowlist's character rules, read from the same constants. Every
 * unsafe character is ASCII; pairs are unsafe only together, as "^^" is.
 * Built on the first package write, not at plugin load. */
let luaCharacterRules: { unsafe: string[]; pairs: string[]; trimmed: number[] } | null = null;
function mathFilterCharacterRules(): { unsafe: string[]; pairs: string[]; trimmed: number[] } {
  if (luaCharacterRules) return luaCharacterRules;
  const ascii = Array.from({ length: 0x80 }, (_, code) => String.fromCharCode(code));
  const unsafe = ascii.filter(char => UNSAFE_MATH_TEXT.test(char));
  luaCharacterRules = {
    unsafe,
    pairs: ascii.flatMap(first => ascii.map(second => first + second))
      .filter(pair => UNSAFE_MATH_TEXT.test(pair) && ![...pair].some(char => UNSAFE_MATH_TEXT.test(char))),
    /** Characters that `trim` removes: a span of only these is empty. */
    trimmed: Array.from({ length: 0x10000 }, (_, code) => code)
      .filter(code => (code < 0xd800 || code > 0xdfff) && !String.fromCharCode(code).trim()),
  };
  return luaCharacterRules;
}

/**
 * A Pandoc Lua filter that applies `isAllowedPandocMath` to Pandoc's own
 * AST. pandoc.yaml runs it on the whole-package render, so math the
 * Markdown filter misread still meets the allowlist before LaTeX. A command
 * name that runs into a non-ASCII character is refused, which is stricter
 * than the TypeScript test only where a non-letter follows the name.
 * Image attributes keep only plain width/height lengths. Other key-value
 * attributes on divs, spans, headings and code are dropped,
 * because the Beamer and listings writers print some of them as raw TeX.
 * An unsafe table or figure placement becomes "tbp".
 */
export function pandocMathFilterLua(siunitxLoaded = false): string {
  const commands = [...MATH_COMMANDS, ...(siunitxLoaded ? SIUNITX_COMMANDS : [])];
  const rules = mathFilterCharacterRules();
  const lines: string[] = [];
  for (let start = 0; start < commands.length; start += 12) lines.push(commands.slice(start, start + 12).join(" "));
  // Command names are ASCII letters, so a long bracket holds them as is.
  return `-- Written by obsidian-molbio with this package. pandoc.yaml runs it after
-- citeproc. It applies the TeX allowlist that filtered the package's
-- Markdown to every math span Pandoc reads: a span that fails prints as
-- code. Raw TeX also prints as code. Allowed math is left as it is.

local commands = {}
for name in ([[
${lines.join("\n")}
]]):gmatch("[A-Za-z]+") do
  commands[name] = true
end
local symbols = {}
for symbol in (${luaString([...CONTROL_SYMBOLS].join(""))}):gmatch(".") do symbols[symbol] = true end
local unsafe = {}
for symbol in (${luaString(rules.unsafe.join(""))}):gmatch(".") do unsafe[symbol:byte()] = true end
local unsafe_pairs = { ${rules.pairs.map(luaString).join(", ")} }
local blank = {}
for _, code in ipairs({ ${rules.trimmed.join(", ")} }) do blank[code] = true end

local function allowed(text)
  for _, pair in ipairs(unsafe_pairs) do
    if text:find(pair, 1, true) then return false end
  end
  local empty = true
  local ok = pcall(function()
    for _, code in utf8.codes(text) do
      if unsafe[code] then error("unsafe") end
      if not blank[code] then empty = false end
    end
  end)
  if not ok or empty then return false end
  local depth, i = 0, 1
  while i <= #text do
    local char = text:sub(i, i)
    if char == "\\\\" then
      -- LuaLaTeX reads every Unicode letter into a control word.
      local name = text:match("^[A-Za-z\\128-\\255]+", i + 1)
      if name then
        if not commands[name] then return false end
        i = i + #name
      else
        if not symbols[text:sub(i + 1, i + 1)] then return false end
        i = i + 1
      end
    elseif char == "{" then
      depth = depth + 1
    elseif char == "}" then
      depth = depth - 1
      if depth < 0 then return false end
    end
    i = i + 1
  end
  return depth == 0
end

local function tex(format)
  local name = format:lower()
  return name == "tex" or name == "latex" or name == "beamer"
end

-- LaTeX cannot break inside \\texttt: long code, such as refused math, would
-- pass the margin. Set it in pieces of eight characters with stretch between.
local break_glue = "\\\\hskip 0pt plus 4pt\\\\relax{}"
local function breakable(el, make)
  if not FORMAT or not tex(FORMAT) or (el.classes and #el.classes > 0) then return nil end
  local text = el.text
  local length = utf8.len(text)
  if not length or length <= 24 then return nil end
  make = make or pandoc.Code
  local pieces, from = {}, 1
  while true do
    local cut = utf8.offset(text, 9, from)
    if not cut or cut > #text then break end
    pieces[#pieces + 1] = make(text:sub(from, cut - 1))
    pieces[#pieces + 1] = pandoc.RawInline("latex", break_glue)
    from = cut
  end
  pieces[#pieces + 1] = make(text:sub(from))
  return pieces
end

function Math(el)
  if allowed(el.text) then return nil end
  local delimiter = el.mathtype == "DisplayMath" and "$$" or "$"
  local code = pandoc.Code(delimiter .. el.text:gsub("\\n+", " ") .. delimiter)
  return breakable(code) or code
end

function RawInline(el)
  if el.format:lower():match("^html") then return pandoc.Code(el.text) end
  if tex(el.format) then
    local code = pandoc.Code((el.text:gsub("\\n+", " ")))
    return breakable(code) or code
  end
end

function RawBlock(el)
  if el.format:lower():match("^html") then return pandoc.CodeBlock(el.text) end
  if tex(el.format) then return pandoc.CodeBlock(el.text) end
end

-- The LaTeX and Beamer writers print some key-value attributes as raw TeX
-- (column widths, frame options, a listings escapechar), so none are kept.
-- Identifiers and classes stay.
local function no_attributes(el)
  if #el.attributes > 0 then
    el.attributes = {}
    return el
  end
end
Div, Span, CodeBlock = no_attributes, no_attributes, no_attributes
local function unsafe_target(target)
  local scheme = (target or ""):lower():match(${luaString("^[%s%c]*([a-z]+):")})
  return scheme == "javascript" or scheme == "vbscript" or scheme == "data"
end
function Link(el)
  if unsafe_target(el.target) then return el.content end
  el.attributes = {}
  return el
end
-- LaTeX halts on a paragraph break in a heading, so a note a heading holds
-- joins its blocks with line breaks.
function Header(el)
  local cleared = no_attributes(el)
  if not FORMAT or not tex(FORMAT) then return cleared end
  local joined = false
  el = el:walk({ Note = function(note)
    if #note.content < 2 then return nil end
    joined = true
    return pandoc.Note({ pandoc.Plain(pandoc.utils.blocks_to_inlines(note.content, { pandoc.LineBreak() })) })
  end })
  if joined or cleared then return el end
end
-- ImageSize.lengthToDim accepts only these units (Pandoc 3.12.1). Each
-- holds the largest length kept in that unit, below TeX's maximum.
local image_units = { ${Object.entries(IMAGE_LENGTH_MAX).map(([unit, max]) => `[${luaString(unit)}] = ${max}`).join(", ")} }
local function outside_image(src)
  local path = (src or ""):gsub("%%(%x%x)", function(h) return string.char(tonumber(h, 16)) end):gsub("\\\\", "/"):gsub("[%s%c]", "")
  if path:match("^/") or path:match("^%a[%w+.-]*:") then return true end
  local depth = 0
  for part in path:gmatch("[^/]+") do
    depth = depth + (part == ".." and -1 or part == "." and 0 or 1)
    if depth < 0 then return true end
  end
end
function Image(el)
  if outside_image(el.src) then return el.caption end
  local kept = {}
  for _, key in ipairs({ "width", "height" }) do
    local value = el.attributes[key]
    if value then
      local number, unit = value:match("^([0-9.]+)[ \t]*([^0-9.]*)$")
      if number and (number:match("^[0-9]+$") or number:match("^[0-9]+[.][0-9]+$"))
        and image_units[unit] and tonumber(number) <= image_units[unit] then kept[key] = value end
    end
  end
  el.attributes = kept
  -- A package gel is written as PDF for LaTeX and as SVG for every other format.
  -- Per-note copies address Figures from their own folder. Match without
  -- relative directory prefixes, but change only the original extension.
  local gel_path = el.src or ""
  while gel_path:sub(1, 3) == "../" or gel_path:sub(1, 2) == "./" do
    gel_path = gel_path:sub(gel_path:sub(1, 3) == "../" and 4 or 3)
  end
  if el.src and not (FORMAT and tex(FORMAT)) and gel_path:find("Figures/digest-gel-", 1, true) == 1 and el.src:sub(-4) == ".pdf" then
    el.src = el.src:sub(1, -4) .. "svg"
  end
  return el
end
function Code(el)
  local cleared = no_attributes(el)
  return breakable(el) or cleared
end

-- natbib and biblatex print citation keys as TeX. A citation with any other
-- character in a key prints as its text.
function Cite(el)
  for _, citation in ipairs(el.citations) do
    if citation.id:find("[^A-Za-z0-9:._-]") then return el.content end
  end
end

-- Under pdfstandard ua-2, LaTeX's tagged \\item reads a top-level "=" in a
-- definition term as a key and halts, so each term is braced. A footnote in
-- a term halts it too, so each moves to the start of the first definition.
function DefinitionList(el)
  if not FORMAT or not tex(FORMAT) then return nil end
  for _, item in ipairs(el.content) do
    local definition, notes = item[2][1], {}
    if definition then
      item[1] = pandoc.Inlines(item[1]):walk({ Note = function(note) notes[#notes + 1] = note; return {} end })
    end
    table.insert(item[1], 1, pandoc.RawInline("latex", "{"))
    table.insert(item[1], pandoc.RawInline("latex", "}"))
    if #notes > 0 then
      local first = definition[1]
      if first and (first.t == "Para" or first.t == "Plain") then
        for index = #notes, 1, -1 do table.insert(first.content, 1, notes[index]) end
      else
        table.insert(definition, 1, pandoc.Plain(notes))
      end
    end
  end
  return el
end

-- Under pdfstandard ua-2, fancyvrb's Verbatim halts in a tagged footnote,
-- so a code block in a note prints as one line of code per line.
local function code_lines(text)
  local lines = {}
  for line in (text .. "\\n"):gmatch("(.-)\\n") do
    if #lines > 0 then lines[#lines + 1] = pandoc.LineBreak() end
    local code = pandoc.Code(line)
    for _, piece in ipairs(breakable(code) or { code }) do lines[#lines + 1] = piece end
  end
  return pandoc.Plain(lines)
end
function Note(el)
  if not FORMAT or not tex(FORMAT) then return nil end
  return el:walk({
    CodeBlock = function(block) return code_lines(block.text) end,
    RawBlock = function(raw) if tex(raw.format) then return code_lines(raw.text) end end,
  })
end

Figure = no_attributes

-- Pandoc 3 gives a table's head, bodies, foot, rows and cells as objects
-- with attributes. Pandoc 2.17 gives each body as a plain table that holds
-- an Attr in attr and has no attributes field.
local function clear_part(part)
  if type(part) ~= "table" and type(part) ~= "userdata" then return end
  local ok, attributes = pcall(function() return part.attributes end)
  if ok and attributes ~= nil then
    if #attributes > 0 then part.attributes = {} end
    return
  end
  local attr = part.attr
  local pairs_ = attr and (attr.attributes or attr[3])
  if pairs_ and #pairs_ > 0 then
    part.attr = pandoc.Attr(attr.identifier or attr[1] or "", attr.classes or attr[2] or {}, {})
  end
end

function Table(el)
  local placed = no_attributes(el)
  local head, foot, bodies = el.head, el.foot, el.bodies or {}
  local parts = { head, foot }
  for _, body in ipairs(bodies) do parts[#parts + 1] = body end
  for _, part in ipairs(parts) do
    clear_part(part)
    for _, rows in pairs({ part.rows, part.head, part.body }) do
      for _, row in ipairs(rows) do
        clear_part(row)
        for _, cell in ipairs(row.cells or {}) do clear_part(cell) end
      end
    end
  end
  el.head, el.foot, el.bodies = head, foot, bodies
  placed = el
  if not FORMAT or not tex(FORMAT) then return placed end
  local wrap = false
  el = el:walk({
    -- The Markdown sanitizer escapes table math as text, not Code.
    Str = function(text)
      if not text.text:find("$", 1, true) then return nil end
      local pieces = breakable(text, pandoc.Str)
      if pieces then wrap = true end
      return pieces
    end,
    RawInline = function(raw)
      if raw.format == "latex" and raw.text == break_glue then wrap = true end
    end,
  })
  if not wrap then return placed and el end
  -- Default l/r/c columns never wrap; widths select paragraph (p) columns.
  -- Pandoc gives a default width as nil.
  local width, specs = 0, el.colspecs
  for _, spec in ipairs(specs) do width = width + (spec[2] or 0) end
  if width == 0 then
    for _, spec in ipairs(specs) do spec[2] = 1 / #specs end
    el.colspecs = specs
  end
  return el
end
`.replace(/%/g, "\\037");
}

/** Only skip closed fences whose opening Pandoc can read as a code block. */
function pandocCodeFences(source: string): { start: number; end: number }[] {
  // Braces introduce attributes, so an incomplete attribute list cannot be
  // accepted as a one-word language name instead.
  const language = /^[^\s`{}]+$/;
  // Require whitespace between attributes; ambiguous or malformed lists are
  // scanned as prose. Separators also prevent overlapping token backtracking.
  const attributes = /^\{[ \t]*(?:(?:#[A-Za-z0-9_:.-]+|\.[A-Za-z][A-Za-z0-9_:.-]*|[A-Za-z][A-Za-z0-9_:.-]*=(?:"(?:[^"\\\r\n]|\\[^\r\n])*"|'(?:[^'\\\r\n]|\\[^\r\n])*'|[^\s{}"'=\\]+)|-)(?:[ \t]+|(?=\})))*\}$/;
  const fences = fencedCodeRanges(source);
  const ranges: { start: number; end: number }[] = [];
  let fenceIndex = 0, skipUntil = 0;
  let comment = false;
  const tags: string[] = [];
  const voidTags = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/;
  // Pandoc lets only a backtick fence interrupt a paragraph, including a lazy
  // block-quote line, and only at the container's column 0: an indented one
  // is paragraph text there. A tilde fence opens only at a block start: after a
  // blank line or fence, or after a heading or rule that itself starts a
  // block. The reader lets no heading or quote interrupt a paragraph, so a
  // heading, rule or bare ">" line after paragraph text is paragraph text.
  // Quote markers count only for a fence inside the same quote.
  const tildeCanOpen = (start: number): boolean => {
    const quoted = /^[ \t]*>/.test(source.slice(start, start + 8));
    for (let at = start; ;) {
      if (at === 0 || ranges.at(-1)?.end === at) return true;
      const lineStart = source.lastIndexOf("\n", at - 2) + 1;
      let previous = source.slice(lineStart, at - 1);
      if (quoted) previous = previous.replace(/^(?:[ \t]*>)*/, "");
      if (/^[ \t]*$/.test(previous)) return true;
      if (!/^ {0,3}#{1,6}(?:[ \t]|$)|^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(previous)) return false;
      at = lineStart;
    }
  };
  // A column-0 backtick fence is paragraph text under a nested list item's
  // paragraph: walk up the paragraph to the line with its item marker. Under
  // a note's or a definition's paragraph it is code until a body line ends
  // the note (a blank line or a note marker) or the definition (a line that
  // opens one); Pandoc reads the rest of the body after the note or definition.
  const nestedItemAbove = (fence: { start: number; unwrapped: string }): boolean => {
    const start = fence.start;
    if (!/^(?:[ \t]*>[ \t]?)*`/.test(source.slice(start, start + 64))) return false;
    const body = fence.unwrapped.replace(/(?:\r?\n|\r)$/, "").split(/\r?\n|\r/).slice(1, -1);
    const cut = (line: RegExp): boolean => body.some(text => line.test(text));
    // Tabs to their columns, so a tab after ">" keeps its other columns as
    // indent; indent before a ">" is nesting too.
    const unquote = (line: string): string => {
      let expanded = "";
      for (const char of line) expanded += char === "\t" ? " ".repeat(4 - expanded.length % 4) : char;
      const quotes = /^(?: *> ?)*/.exec(expanded)![0];
      return (/^ /.test(quotes) ? " " : "") + expanded.slice(quotes.length);
    };
    // Every Pandoc list marker, also an empty-start item.
    // Pandoc reads an uppercase letter and a period as a marker only before
    // two spaces or a tab, so "E. coli" is text.
    const marker = new RegExp(String.raw`^[ \t]*(?![A-Z]\. [^ \t\r\n])${LIST_MARKER}(?:[ \t]+[^ \t\r\n]|[ \t]*\r?$)`, "u");
    // A marker-shaped line cannot start a list halfway through an ordinary
    // paragraph ("Grow\n  mix. well"). It can start a nested item under an
    // existing list, note or definition. Check the paragraph's beginning
    // before treating its indented continuation as a container.
    const hasListContext = (at: number, first: string): boolean => {
      for (; at > 0 && ranges.at(-1)?.end !== at;) {
        const lineStart = source.lastIndexOf("\n", at - 2) + 1;
        const previous = unquote(source.slice(lineStart, at - 1));
        if (/^[ \t]*\r?$/.test(previous)) break;
        // An enclosing marker is enough to keep the conservative nested-list
        // treatment, including after a setext heading or another block.
        if (marker.test(previous) || /^ {0,3}(?:\[\^[^\]\s]+\]:|[:~](?:[ \t]|\r?$))/.test(previous)) return true;
        first = previous;
        at = lineStart;
      }
      return marker.test(first) || /^ {0,3}(?:#{1,6}(?:[ \t]|$)|([-*_])(?:[ \t]*\1){2,}[ \t]*\r?$)/.test(first);
    };
    // An item's later paragraph is paragraph text there at any depth.
    let indented = false, later = false;
    for (let at = start; at > 0;) {
      const lineStart = source.lastIndexOf("\n", at - 2) + 1;
      const previous = unquote(source.slice(lineStart, at - 1));
      // A blank line ends the walk unless an item's next paragraph follows it.
      if (/^[ \t]*\r?$/.test(previous)) { if (!indented) return false; indented = false; later = true; at = lineStart; continue; }
      if (marker.test(previous)) return (later || /^[ \t]/.test(previous)) && hasListContext(lineStart, previous);
      if (/^ {0,3}\[\^[^\]\s]+\]:/.test(previous) && cut(/^[ \t]*$|^ {0,3}\[\^[^\]\s]+\]/)) return true;
      if (/^ {0,3}[:~](?:[ \t]|\r?$)/.test(previous) && cut(/^ {0,3}[:~][ \t]/)) return true;
      indented = /^[ \t]/.test(previous);
      at = lineStart;
    }
    return false;
  };
  for (const line of source.matchAll(/[^\n]*(?:\n|$)/g)) {
    const start = line.index!;
    if (start < skipUntil) continue;
    while (fenceIndex < fences.length && fences[fenceIndex].start < start) fenceIndex++;
    const fence = fences[fenceIndex];
    if (fence?.start === start && fence.closed) {
      // Keep the existing conservative treatment of nested containers with
      // dollars: their code/prose boundary depends on the surrounding block.
      if ((!fence.info || language.test(fence.info) || attributes.test(fence.info))
        && ((!/^(?: {0,3}~| {1,3}`)/.test(fence.unwrapped) && !nestedItemAbove(fence)) || tildeCanOpen(start)) && !comment && !tags.length
        && (!fence.containerDepth || !source.slice(start, fence.end).includes("$"))) {
        ranges.push(fence);
        skipUntil = fence.end;
        continue;
      }
    }
    // A fence marker inside HTML is text, not a Markdown code opener. Track
    // comments and open tags conservatively, including multi-line comments.
    for (const token of line[0].matchAll(/<!--|-->|<\/?([A-Za-z][A-Za-z0-9:-]*)\b[^>]*(?:>|$)/g)) {
      if (token[0] === "<!--") { if (!comment) comment = true; continue; }
      if (token[0] === "-->") { comment = false; continue; }
      if (comment) continue;
      const tag = token[1].toLowerCase();
      if (token[0].startsWith("</")) {
        const index = tags.lastIndexOf(tag);
        if (index >= 0) tags.length = index;
      } else if (!voidTags.test(tag) && !token[0].endsWith("/>")) tags.push(tag);
    }
  }
  return ranges;
}

/** A run that Pandoc could read as a fence marker if the filter did not. */
function lineLeadingRun(source: string, start: number, marker: string): number {
  let end = start;
  while (source[end] === marker) end++;
  if (end - start < 3) return 0;
  let lineStart = start;
  for (; lineStart > 0 && source[lineStart - 1] !== "\n"; lineStart--) {
    if (!/[ \t>+*.)0-9-]/.test(source[lineStart - 1])) return 0;
  }
  return /^[ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t][ \t>]*)*$/.test(source.slice(lineStart, start)) ? end - start : 0;
}

/** A list marker, in any style Pandoc reads, and the whitespace, quote
 * markers and further list markers that may lead a line. An example label
 * may hold any Unicode letter or number. */
const LIST_MARKER = String.raw`(?:[-+*]|\(?(?:\d+|[A-Za-z]|[ivxlcdmIVXLCDM]+|#|@[\p{L}\p{N}_-]*)[.)])`;
const LINE_LEAD = new RegExp(`^[ \t>]*(?:${LIST_MARKER}(?=[ \t]|$)[ \t>]*)*`, "u");
const TABLE_LEAD = new RegExp(`^[ \t>]*(?:(?:${LIST_MARKER}|[:~]|\\[\\^[^\\]\\s]+\\]:)(?=[ \t]|$)[ \t>]*)*`, "u");

/** Columns of leading whitespace, with Pandoc's four-column tab stops. */
function columns(whitespace: string): number {
  let column = 0;
  for (const char of whitespace) column = char === "\t" ? column + 4 - column % 4 : column + 1;
  return column;
}

/**
 * The only places a math span may open and close: plain paragraphs and plain
 * list item text. Text is cut into chunks at blank lines and at the fences
 * the filter keeps. A chunk qualifies only if its first line is plain and
 * no line in it can start any other block: a heading, quote, table, line
 * block, definition, note or reference definition, fenced div, HTML block,
 * rule or setext underline. Lazy lines join that block, so the whole chunk
 * is text. So is a chunk before a definition, a chunk that may open as
 * indented code, everything inside a fenced div, and a YAML header. A
 * qualifying chunk is cut again before every list marker, so no span joins
 * two items.
 *
 * The reader lets no heading, quote or table interrupt a paragraph, so after
 * a plain first line those lines are paragraph text, and the chunk still
 * qualifies. Their dollars print as text, and so do the plain lines after
 * them up to the next list item.
 */
function mathBlocks(source: string, fences: { start: number; end: number }[]): { start: number; end: number }[] {
  type Line = { start: number; end: number; plain: boolean; inert: boolean; item: boolean; code: boolean; definition: boolean };
  const chunks: Line[][] = [];
  let chunk: Line[] = [];
  let fenceIndex = 0, divDepth = 0, headerEnd = 0, piped = false;
  const lines = [...source.matchAll(/[^\n]*(?:\n|$)/g)].filter(line => line[0] || line.index! < source.length);
  // A YAML header is body text to the reader; it prints as text.
  if (/^---[ \t]*$/.test(lines[0]?.[0].replace(/\n$/, "") ?? "")) {
    const close = lines.findIndex((line, index) => index > 0 && /^(?:---|\.\.\.)[ \t]*\n?$/.test(line[0]));
    if (close > 0) headerEnd = lines[close].index! + lines[close][0].length;
  }
  for (const [index, match] of lines.entries()) {
    const start = match.index!, text = match[0].replace(/\n$/, "");
    while (fenceIndex < fences.length && fences[fenceIndex].end <= start) fenceIndex++;
    if (start < headerEnd || fences[fenceIndex]?.start <= start || /^[ \t]*$/.test(text)) {
      if (chunk.length) chunks.push(chunk);
      chunk = [];
      piped = false;
      continue;
    }
    const lead = LINE_LEAD.exec(text)![0];
    const content = text.slice(lead.length);
    const item = /[^ \t>]/.test(lead);
    // Indented code: four columns in at a chunk's start, or five past a marker.
    const code = columns(/^[ \t]*/.exec(text)![0]) >= 4;
    // A pipe table's separator row, with pipes or org-style pluses.
    const separator = /^[ \t|:+-]+$/.test(text) && /[|+]/.test(text) && text.includes("-");
    const plain = !lead.includes(">") && content !== "" && divDepth === 0
      && !(item && columns(/[ \t]*$/.exec(lead)![0]) >= 5)
      && !/^(?:[|:]|<[\p{L}/!?]|#{1,6}(?:[ \t]|$)|~(?:[ \t]|$)|`{3}|~{3}|[Tt]able:)/u.test(content)
      // A reference definition's label may nest, escape or quote brackets
      // and span lines, and the definition ends at its line break. Any line
      // holding "]:" may end one, so its whole chunk is text.
      && !content.includes("]:")
      && !/^ {0,3}(?:=+|-+)[ \t]*$|^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(text) && !separator
      // A Pandoc title block opens the document.
      && !(index === 0 && content.startsWith("%"));
    // A heading, quote or "|" row that no list marker opens. A separator row
    // counts only under a "|" row; under any other line it makes a table.
    const inert = !plain && !item && divDepth === 0
      && (lead.includes(">") || /^#{1,6}(?:[ \t]|$)/.test(content) || (separator ? piped : content.startsWith("|")));
    piped = !item && content.startsWith("|");
    // A fenced div and all it holds are text, to the matching closer.
    if (/^:{3,}/.test(content)) {
      if (/^:{3,}[ \t]*$/.test(content)) divDepth = Math.max(0, divDepth - 1);
      else divDepth++;
    }
    chunk.push({ start, end: start + text.length, plain, inert, item, code, definition: /^[:~](?:[ \t]|$)/.test(content) && !lead.includes(">") });
  }
  if (chunk.length) chunks.push(chunk);
  const blocks: { start: number; end: number }[] = [];
  for (const [index, rows] of chunks.entries()) {
    // A definition's term is the chunk before it.
    if (rows[0].code || !rows[0].plain || chunks[index + 1]?.[0].definition || !rows.every(row => row.plain || row.inert)) continue;
    let open = false;
    for (const line of rows) {
      if (!line.plain) open = false;
      else if (line === rows[0] || line.item) {
        blocks.push({ start: line.start, end: line.end });
        open = true;
      } else if (open) blocks.at(-1)!.end = line.end;
    }
  }
  return blocks;
}

/** A line Pandoc could read as a new list item, in any marker style: a
 * bullet, or a first word with no TeX syntax that ends in "." or ")". */
const MAYBE_ITEM = /^[ \t>]*(?:[-+*]|\(?[^\s\\{}()$]*[.)])(?:[ \t]|$)/;

/** The run around `index` up to an unescaped space, tab or newline, and
 * whether it holds a dollar, backslash, backtick or ampersand, or an "@"
 * before a character that makes the attribute pass escape a citation key.
 * A plain key, as in ^[@smith2020, p. 4], leaves an inline note whole. */
function wordAround(source: string, index: number): { end: number; tex: boolean } {
  const unescaped = (at: number): boolean => {
    let slashes = 0;
    while (source[at - 1 - slashes] === "\\") slashes++;
    return source[at] === "\n" || slashes % 2 === 0;
  };
  let start = index;
  while (start > 0 && !(/[ \t\n]/.test(source[start - 1]) && unescaped(start - 1))) start--;
  let end = index;
  while (end < source.length && !(/[ \t\n]/.test(source[end]) && unescaped(end))) end++;
  return { end, tex: /[$\\`&]|@\S*[{*#%+?<>~]/.test(source.slice(start, end)) };
}

/** Pandoc writes "|", "<", ">", "~", a backslash and an ellipsis in text as
 * TeX control words, with a space only before a letter it knows. LuaLaTeX
 * reads a mark after one (U+FE0F, a combining mark, an unassigned code
 * point, or a letter newer than Pandoc's Unicode) as part of the word and
 * halts, so a zero-width space, which Pandoc writes as \hspace{0pt}, ends
 * the word first. Entities count for the text they decode to. */
const WORD_CHARACTER = /^(?:[\p{M}\p{Cn}]|(?![\0-\u07ff])\p{L})/u;
const CONTROL_WORD_END = /(?:[|<>~\u2026]|\.\.\.|(?:^|[^\\])(?:\\\\)+|&(?:#[xX]0*(?:7[cCeE]|3[cCeE]|5[cC]|2026)|#0*(?:124|60|62|92|126|8230)|lt|LT|gt|GT|vert|verbar|VerticalLine|bsol|hellip|mldr);)$/;
const ENTITY = /&(?:#[xX]([\da-fA-F]{1,6})|#(\d{1,7})|(DownBreve|tdot|TripleDot|DotDot));/y;
const MARK_ENTITIES: Record<string, number> = { DownBreve: 0x311, tdot: 0x20db, TripleDot: 0x20db, DotDot: 0x20dc };
function endsControlWord(markdown: string, source: string, at: number): boolean {
  let text = source.slice(at, at + 2);
  if (source[at] === "&") {
    ENTITY.lastIndex = at;
    const entity = ENTITY.exec(source);
    if (!entity) return false;
    const code = entity[3] ? MARK_ENTITIES[entity[3]] : parseInt(entity[1] ?? entity[2], entity[1] ? 16 : 10);
    text = code <= 0x10ffff ? String.fromCodePoint(code) : "";
  }
  return WORD_CHARACTER.test(text) && CONTROL_WORD_END.test(markdown.slice(-24));
}

/** A code span that holds a dollar keeps its code, but each dollar goes
 * outside it, escaped: if Pandoc reads the opening backtick as part of
 * other syntax, no live dollar is left for it to pair. A rejected math span
 * is quoted the same way, so the filter never emits a code span holding a
 * dollar, and an escaped dollar keeps each piece from joining a backtick
 * run next to the span. */
function codeWithoutDollars(content: string): string {
  return content.split("$").map(part => {
    const [, lead, code, trail] = /^(\s*)(.*?)(\s*)$/.exec(part)!;
    if (!code) return part;
    const delimiter = "`".repeat(Math.max(0, ...[...code.matchAll(/`+/g)].map(run => run[0].length)) + 1);
    const pad = /^`|`$/.test(code) ? " " : "";
    return `${lead}${delimiter}${pad}${code}${pad}${delimiter}${trail}`;
  }).join("\\$");
}

/** Backticks in HTML syntax, attributes, a citation key or a link
 * destination do not open inline code. With no closer, Pandoc reads the
 * opener as text, and so does the scanner. */
/** The end of the tag at start: its first ">" outside quotes. */
function tagClose(source: string, start: number): number {
  let quote = "";
  for (let i = start + 1; i < source.length; i++) {
    const char = source[i];
    if (quote) { if (char === quote) quote = ""; continue; }
    if (char === '"' || char === "'") quote = char;
    else if (char === ">") return i + 1;
  }
  return source.length;
}

/** With styleVerbatim false, a style's text is read as prose. */
function nonCodeSyntaxEnd(source: string, start: number, styleVerbatim = true): number {
  if (source[start] === "<") {
    if (source.startsWith("<!--", start)) {
      const end = source.indexOf("-->", start + 4);
      return end < 0 ? start : end + 3;
    }
    if (!source.includes(">", start)) return start;
    // Pandoc keeps a verbatim HTML block raw to its matching close tag and
    // reads the rest of that line as a new paragraph. A pre, script or
    // textarea is one anywhere, but a style only where a block starts:
    // inside a paragraph its tags are inline, and Pandoc reads the text
    // between them as Markdown, citations and attributes too. The scanner
    // cannot always tell which, so the math filter keeps every style's text
    // and the attribute pass reads it as prose.
    const verbatim = /^<(pre|script|style|textarea)(?=[\s/>])/i.exec(source.slice(start, start + 10))?.[1];
    if (verbatim && (verbatim.toLowerCase() !== "style" || styleVerbatim)) {
      const tags = new RegExp(`<(/?)${verbatim}(?=[\\s/>])`, "gi");
      tags.lastIndex = start;
      let depth = 0;
      for (let tag = tags.exec(source); tag; tag = tags.exec(source)) {
        if (!tag[1]) depth++;
        else if (--depth === 0) {
          const close = source.indexOf(">", tags.lastIndex);
          if (close >= 0) return close + 1;
        }
      }
    }
    // An email autolink's mailbox may start with a digit, and holds no
    // space; Pandoc reads no tag name that starts with one.
    if (/^<\p{N}/u.test(source.slice(start, start + 3))) {
      const autolink = /<[^\s<>]*>/y;
      autolink.lastIndex = start;
      return autolink.exec(source) ? autolink.lastIndex : start;
    }
    if (/^<\/?\p{L}|^<[!?]/u.test(source.slice(start, start + 4))) return tagClose(source, start);
  }
  // Pandoc reads {…} after a span, link, autolink or code span (ours too) as
  // attributes, and @{…} as a citation key; neither crosses a blank line.
  const attributes = source[start] === "{" && /[\])>`$]/.test(source[start - 1] ?? "");
  if (attributes || source.startsWith("](", start)) {
    const blank = /\n[ \t]*\n/g;
    blank.lastIndex = start;
    const paragraphEnd = blank.exec(source)?.index ?? source.length;
    let depth = 1, angle = false, quote = "", nested = 0;
    for (let i = start + (attributes ? 1 : 2); i < paragraphEnd; i++) {
      const char = source[i];
      if (char === "\\") { i++; continue; }
      if (quote) {
        if (char !== quote) continue;
        // Pandoc's link title closes only at a quote that no letter or digit
        // follows; any other quote opens a nested title.
        if (!attributes && /^[\p{L}\p{N}]/u.test(source.slice(i + 1, i + 3))) nested++;
        else if (nested) nested--;
        else quote = "";
        continue;
      }
      if (attributes) {
        if ((char === '"' || char === "'") && source[i - 1] === "=") quote = char;
        else if (char === "}") return i + 1;
        continue;
      }
      if (angle) { if (char === ">") angle = false; continue; }
      if (char === "<") angle = true;
      else if ((char === '"' || char === "'") && /\s/.test(source[i - 1])) quote = char;
      else if (char === "(") depth++;
      else if (char === ")" && --depth === 0) return i + 1;
    }
    // An unclosed quote or angle can still close at the first "}" or ")".
    return source.slice(start, paragraphEnd).includes(attributes ? "}" : ")") ? paragraphEnd : start;
  }
  // Pandoc reads no citation right after a letter, digit or unescaped ".",
  // as in x@{k} or e.g.@k; that "@" is text. After an emphasis closer it
  // reads none either, but the scanner reads one there: its key prints as
  // text either way.
  if (source[start] === "@") {
    let slashes = 0;
    while (source[start - 2 - slashes] === "\\") slashes++;
    if (/[\p{L}\p{N}]/u.test(source[start - 1] ?? "") || (source[start - 1] === "." && slashes % 2 === 0)) return start;
  }
  if (source.startsWith("@{", start)) {
    let depth = 0;
    for (let i = start + 1; i < source.length && !/\s/.test(source[i]); i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}" && --depth === 0) return i + 1;
    }
    return start;
  }
  // A plain citation key keeps "$" and other punctuation between word
  // characters (@a$x), and ":" or "/" before "/" (@doi://x).
  if (source[start] === "@") {
    const key = /[\p{L}\p{N}_*](?:[\p{L}\p{N}_]|[:.#$%&+?<>~/-](?=[\p{L}\p{N}_])|[:/](?=\/))*/uy;
    key.lastIndex = start + 1;
    return key.exec(source) ? key.lastIndex : start;
  }
  if (source[start] === "[") {
    // A note reference is one piece of text to Pandoc, defined or not.
    const note = /\[\^[^ \t\n^[\]]+\]/y;
    note.lastIndex = start;
    if (note.exec(source)) return note.lastIndex;
    // A reference definition's destination and title are text to Pandoc.
    let lineStart = start;
    while (lineStart > 0 && /[ \t>]/.test(source[lineStart - 1])) lineStart--;
    if (lineStart > 0 && source[lineStart - 1] !== "\n") return start;
    const definition = /\[(?!\^)[^\]\n]+\]:[^\n]*(?:\n[ \t>]*["'(][^\n]*)?/y;
    definition.lastIndex = start;
    return definition.exec(source) ? definition.lastIndex : start;
  }
  return start;
}

/**
 * Scan in reading order: code opened before math is inert; code-like syntax
 * inside math must pass the same TeX check. A span opens and closes inside
 * one block from `mathBlocks`; every other dollar is escaped and prints as
 * text, so none can form a new span with a later note or generated heading.
 * Call on a whole document after all Markdown/privacy/link rewrites.
 */
export function sanitizePandocMath(source: string, siunitxLoaded = false, textOnly = false): { markdown: string; hasMath: boolean } {
  // Pandoc deletes every carriage return before it parses, so "\<CR>x" and
  // "^<CR>^" must be read as Pandoc and TeX will read them.
  source = source.replace(/\r/g, "");
  const literalFences = pandocCodeFences(source);
  // Text only, as in a YAML header: every dollar prints as text.
  const blocks = textOnly ? [] : mathBlocks(source, literalFences);
  let fenceIndex = 0, blockIndex = 0;
  let syntaxEnd = 0, caretFrom = 0, word = { end: 0, tex: false }, inTag = false;
  const entities = new Set<number>();
  let markdown = "", hasMath = false;
  for (let i = 0; i < source.length;) {
    while (fenceIndex < literalFences.length && literalFences[fenceIndex].end <= i) fenceIndex++;
    const literal = literalFences[fenceIndex];
    if (literal?.start === i) {
      markdown += source.slice(i, literal.end);
      i = literal.end;
      continue;
    }
    if (i >= syntaxEnd && (/[<[{@]/.test(source[i]) || source.startsWith("](", i))) {
      syntaxEnd = nonCodeSyntaxEnd(source, i);
      inTag = source[i] === "<" && autolinkEnd(source, i) < 0;
      // A tag, link, attribute, citation, reference definition or comment
      // scan can run past where Pandoc stops (an unclosed quote or title, a
      // definition Pandoc reads as prose, a comment opener in indented code),
      // and Pandoc may read a style's text as Markdown, so carets past such
      // an opener stay checked. A table cell edge can cut a note label, so
      // only the label's own caret goes unchecked.
      caretFrom = syntaxEnd > i && source.startsWith("[^", i) ? i + 2 : i + 1;
      // Pandoc keeps an autolink's backslashes, carets and dollars, so an
      // escape there would change the link. It decodes entities, so the
      // characters an escape would change go in as entities; read as text,
      // an entity opens nothing. The URI ends before trailing punctuation,
      // so only an entity that a letter, digit or entity follows is whole,
      // and Pandoc leaves an entity after a bare "&" undecoded.
      const autolink = source[i] === "<" ? autolinkEnd(source, i) : -1;
      if (autolink > 0 && wordAround(source, i).tex && !source.slice(i, autolink).includes("&")) {
        syntaxEnd = autolink;
        for (let at = autolink - 2, follows = false; at > i; at--) {
          if (!/[\\^~$`]/.test(source[at])) follows = /[\p{L}\p{N}]/u.test(source[at]);
          else if (follows) entities.add(at);
        }
      }
    }
    if (entities.has(i)) {
      markdown += `&#${source.charCodeAt(i++)};`;
      continue;
    }
    if (source[i] === "\\" && i + 1 < source.length) {
      // Pandoc can pair dollars differently around spaces, digits, links,
      // tables and HTML. Outside checked spans, no control word may remain
      // for a different pairing to expose. Existing escaped pairs stay put.
      // LuaLaTeX reads any Unicode letter as part of a control word.
      if (source.charCodeAt(i + 1) > 0x7f && endsControlWord("\\\\", source, i + 1)) {
        markdown += "\\\\\u200B";
        i++;
        continue;
      }
      markdown += (/^[!-\/:-@[-`{-~ \n]$/.test(source[i + 1]) ? "" : "\\") + source.slice(i, i + 2);
      i += 2;
      // An escaped caret can be the first half of TeX's ^^ preprocessing.
      if (source[i - 1] === "^" && source[i] === "^") {
        while (source[i] === "^") { markdown += "\\^"; i++; }
      }
      continue;
    }
    if (source.startsWith("^^", i)) {
      while (source[i] === "^") { markdown += "\\^"; i++; }
      continue;
    }
    // Pandoc unescapes superscript and subscript text and then reads it
    // again, so an escaped dollar there pairs as math, an escaped control
    // word, an entity or a code span with a raw attribute runs as TeX, and a
    // citation key loses its escape. Such text holds no unescaped space, so
    // no caret or tilde in a word with a dollar, backslash, backtick,
    // ampersand or such a key may open or close one.
    if ((source[i] === "^" || source[i] === "~") && i >= caretFrom) {
      // Plain script contents are safe even when the adjacent word has TeX.
      const safe = /^([\^~])[\p{L}\p{M}\p{N}^~.,()+*/=-]+\1/u.exec(source.slice(i));
      if (safe && !/\^\^|~~/.test(safe[0])) {
        const stack: string[] = [];
        let end = 0;
        for (const char of safe[0]) {
          end += char.length;
          if (char !== "^" && char !== "~") continue;
          if (stack[stack.length - 1] === char) stack.pop(); else stack.push(char);
          if (!stack.length) break;
        }
        if (!stack.length) { markdown += safe[0].slice(0, end); i += end; continue; }
      }
      if (i >= word.end) word = wordAround(source, i);
      if (word.tex) { markdown += `\\${source[i++]}`; continue; }
    }
    // Outside the fences the filter keeps, a line-leading run of three
    // backticks or tildes is text: Pandoc opens a fence at ```x``` and the
    // scanner does not, and a tilde fence the filter rejects can close or
    // open where the scanner did not. Escaped, both read it as text, so
    // every later fence stays in phase with Pandoc's.
    const fenceRun = source[i] === "`" || source[i] === "~" ? lineLeadingRun(source, i, source[i]) : 0;
    if (fenceRun) {
      markdown += `\\${source[i]}`.repeat(fenceRun);
      i += fenceRun;
      continue;
    }
    if (source[i] === "`") {
      if (i < syntaxEnd) { markdown += "\\`"; i++; continue; }
      const delimiter = /^`+/.exec(source.slice(i))![0];
      const runs = /`+/g;
      runs.lastIndex = i + delimiter.length;
      let close: RegExpExecArray | null;
      do { close = runs.exec(source); } while (close && close[0].length !== delimiter.length);
      // A block (heading, fence, list, etc.) may interrupt a paragraph even
      // without a blank line. Never trust a cross-line code match to hide TeX.
      if (close && !/[\r\n]/.test(source.slice(i, close.index))) {
        const end = close.index + delimiter.length;
        const code = source.slice(i + delimiter.length, close.index);
        markdown += code.includes("$") ? codeWithoutDollars(code) : source.slice(i, end);
        i = end;
      } else {
        markdown += "\\`".repeat(delimiter.length);
        i += delimiter.length;
      }
      continue;
    }
    if (source[i] !== "$") {
      // The text of a tag or comment prints nothing, and may be text.
      if ((i >= syntaxEnd || inTag) && (source.charCodeAt(i) > 0x7f || source[i] === "&") && endsControlWord(markdown, source, i)) markdown += "\u200B";
      markdown += source[i++];
      continue;
    }
    // Pandoc reads a dollar in a link destination, tag or comment as text,
    // and so is every dollar outside a plain paragraph or list item.
    while (blockIndex < blocks.length && blocks[blockIndex].end <= i) blockIndex++;
    const block = blocks[blockIndex];
    if (i < syntaxEnd || !block || block.start > i) { markdown += "\\$"; i++; continue; }
    const delimiter = source[i + 1] === "$" ? "$$" : "$";
    let end = i + delimiter.length;
    for (; end < block.end; end++) {
      if (source[end] === "\\") { end++; continue; }
      if (source.startsWith(delimiter, end) || (delimiter === "$" && source[end] === "\n")) break;
    }
    const body = source.slice(i + delimiter.length, end);
    const span = source.slice(i, end + delimiter.length);
    const lineEnd = source.indexOf("\n", end);
    // A span closes inside its block. Pandoc opens $ math only before a
    // non-space, and closes it only after a non-space that no digit
    // follows. Pandoc pairs any other dollar differently or not at all, so
    // it stays text: escape it and scan on, so that every live dollar has
    // the filter's partner. A list item can start on any line the filter
    // misreads, so $ math never crosses a line break, and $$ math never
    // continues onto a line that could open an item.
    if (end + delimiter.length > block.end || !source.startsWith(delimiter, end)
      || (delimiter === "$" && (/^\s|\s$|\n/.test(body) || /^[0-9]/.test(source.slice(end + 1, end + 2))))
      || source.slice(i, lineEnd < 0 ? source.length : lineEnd).split("\n").slice(1).some(line => MAYBE_ITEM.test(line))) {
      markdown += "\\$".repeat(delimiter.length);
      i += delimiter.length;
      continue;
    }
    if (isAllowedPandocMath(body, siunitxLoaded)) {
      markdown += span;
      hasMath = true;
    } else markdown += codeWithoutDollars(span.replace(/\n+/g, " "));
    i = end + delimiter.length;
  }
  return { markdown, hasMath };
}

// One Pandoc attribute: an identifier, a class, the unnumbered mark or a
// key-value pair, after spaces and at most one line break (a quote marker may
// start the next line). Shapes are looser than Pandoc's, so a list Pandoc
// reads is never left unread here. Pandoc ends a bare value only at a space,
// tab, line break or "}", not at other Unicode spaces such as U+00A0 or a
// form feed; it reads a quote followed by a space as part of a bare value,
// where a space is Haskell's isSpace: not U+2028, U+2029 or U+FEFF, which
// JavaScript's \s includes; and "-" is a mark of its own, so it may touch
// the next attribute ("{-.c k=v}").
const ATTRIBUTE_TOKEN = /[ \t]*(?:\n[ \t>]*)?(?:([#.][^\s{}"'=]+|-)|[^\s{}"'=#.-][^\s{}"'=]*=(?:"(?![\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000])(?:\\[\s\S]|[^"\\])*"|'(?![\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000])(?:\\[\s\S]|[^'\\])*'|(?:\\[\s\S]|[^ \t\n\r}\\])*))/uy;

// Match Pandoc 3.12.1 ImageSize.lengthToDim, without TeX or entity syntax.
const IMAGE_LENGTH = /^([0-9]+(?:\.[0-9]+)?)[ \t]*(cm|mm|in|inch|px|pt|pc|em|%)?$/;
// TeX halts on a dimension over 16383.99999pt, and graphicx sooner: given a
// width and a height, it scales a 1x1 px image (1bp at 72 dpi) to 16261pt
// but halts at 16322pt. The writer cannot know an image's natural size, so
// one limit holds for all: the largest length kept in each unit is at most
// 16060pt, with TeX's own factors, a pixel at 72 dpi or more (Pandoc's
// default is 96), an em of up to an inch, and for a percentage a line width
// or text height of up to 3200pt.
const IMAGE_LENGTH_MAX: Record<string, number> = { "": 16000, px: 16000, pt: 16000, pc: 1333, in: 222, inch: 222,
  cm: 564, mm: 5644, em: 222, "%": 500 };
const isImageLength = (value: string): boolean => {
  const length = IMAGE_LENGTH.exec(value);
  return !!length && Number(length[1]) <= IMAGE_LENGTH_MAX[length[2] ?? ""];
};

/** Rewrite a list without pairs, except plain image dimensions when requested. */
function attributesWithoutPairs(source: string, start: number, image = false): { text: string; end: number } | undefined {
  const kept: string[] = [];
  let at = start + 1, pairs = false;
  for (;;) {
    ATTRIBUTE_TOKEN.lastIndex = at;
    const token = ATTRIBUTE_TOKEN.exec(source);
    if (!token || token[0].trim() === "") break;
    if (token[1]) {
      if (token[1] === "#refs") { kept.push("#note-refs"); pairs = true; }
      else kept.push(token[1]);
    }
    else {
      const pair = token[0].trim();
      const dimension = /^(width|height|latex-placement)=(?:"([^"]*)"|'([^']*)'|(.*))$/.exec(pair);
      const value = dimension?.[2] ?? dimension?.[3] ?? dimension?.[4] ?? "";
      // This becomes a Figure attribute on a standalone image. Keep EXP's
      // already-sanitized float placement; the Image writer ignores it.
      if (image && dimension && (dimension[1] === "latex-placement"
        ? /^(?:!?[htbp]+!?|H)$/.test(value) : isImageLength(value))) kept.push(pair);
      else pairs = true;
    }
    at = ATTRIBUTE_TOKEN.lastIndex;
  }
  const close = /[ \t]*(?:\n[ \t>]*)?\}/y;
  close.lastIndex = at;
  if (!pairs || !close.exec(source)) return undefined;
  return { text: `{${kept.join(" ")}}`, end: close.lastIndex };
}

/** A note copy rendered alone runs without the Lua filter, and the LaTeX and
 * Beamer writers print some key-value attributes as raw TeX (column widths,
 * frame options, a listings escapechar). Drop the pairs from fences, divs,
 * headings, spans and code, as the filter does; identifiers and classes stay.
 * Images keep plain width/height lengths and the sanitized Figure placement.
 * A citation whose key holds a symbol other than "_:./-" becomes text,
 * because natbib and biblatex print keys as TeX. Expects filtered math. */
export function dropPandocKeyValueAttributes(source: string): string {
  // Pandoc deletes every carriage return before it parses, so "{a=b\r\nc=d}"
  // is one list. A copy with nothing to drop keeps its exact bytes.
  if (source.includes("\r")) {
    const text = source.replace(/\r/g, "");
    const dropped = dropPandocKeyValueAttributes(text);
    return dropped === text ? source : dropped;
  }
  // Only a fence the math filter keeps is surely code to Pandoc; the body of
  // any other is scanned as prose, so a misread fence leaves no pair live.
  const literal = new Set(pandocCodeFences(source).map(fence => fence.start));
  let markdown = "", at = 0;
  for (const fence of fencedCodeRanges(source)) {
    if (fence.start < at) continue;
    markdown += dropProseAttributes(source.slice(at, fence.start));
    const lineEnd = source.indexOf("\n", fence.start);
    const opener = source.slice(fence.start, lineEnd < 0 ? fence.end : Math.min(lineEnd, fence.end));
    // Pandoc reads a language word and then "{" with or without a space
    // between, and the list may run onto the next line.
    const lead = /([`~])\1{2,}[ \t]*(?:[^`{}\s]+)?[ \t]*(?=\{)/.exec(opener);
    const brace = lead ? fence.start + lead.index + lead[0].length : -1;
    const rewritten = brace < 0 ? undefined : attributesWithoutPairs(source, brace);
    const listEnd = rewritten && rewritten.end <= fence.end ? rewritten.end : -1;
    markdown += listEnd < 0 ? opener : source.slice(fence.start, brace) + rewritten!.text;
    const body = source.slice(listEnd < 0 ? fence.start + opener.length : listEnd, fence.end);
    markdown += literal.has(fence.start) ? body : dropProseAttributes(body);
    at = fence.end;
  }
  return markdown + dropProseAttributes(source.slice(at));
}

const CONTAINER_PREFIX = String.raw`(?:[ \t]*(?:>|[-+*]|\d{1,9}[.)])(?=[ \t]|$))*[ \t]*`;
const HEADING_LINE = new RegExp(`^${CONTAINER_PREFIX}#{1,6}(?=[ \\t]|$)`);
const SETEXT_LINE = new RegExp(`^${CONTAINER_PREFIX}(?:=+|-+)[ \\t]*$`);
const REFERENCE_PREFIX = new RegExp(`^${CONTAINER_PREFIX}$`);
const DIV_OPENER = new RegExp(`^${CONTAINER_PREFIX}:{3,}[ \\t]*$`);

const REFERENCE_TAIL = [
  /^[ \t>]*\S+[ \t]*$/,
  /^[ \t>]*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\([^()]*\))[ \t]*(?:\{.*\})?[ \t]*$/,
  /^[ \t>]*\{.*\}[ \t]*$/,
];

function referenceDefinitionEnd(source: string, start: number): number {
  const lineEnd = (at: number): number => (source.indexOf("\n", at) + 1 || source.length + 1) - 1;
  let end = lineEnd(start);
  // The URL may sit on the next line, then a title, then attributes.
  for (const [index, tail] of REFERENCE_TAIL.entries()) {
    if (index === 0 && /[^ \t]/.test(source.slice(start, end))) continue;
    const next = lineEnd(end + 1);
    if (end < source.length && tail.test(source.slice(end + 1, next))) end = next;
  }
  return end;
}

/** Some of the URI schemes Pandoc reads in an autolink. Pandoc reads
 * <zz:@a#b> as text and a Cite; a scheme missing here only has its "@"
 * keys checked. */
const AUTOLINK_SCHEMES = new Set(["data", "file", "ftp", "git", "gopher", "http", "https", "irc", "mailto",
  "news", "nntp", "ssh", "tel", "telnet", "urn", "ws", "wss", "xmpp"]);

/** The end of the URI autolink Pandoc reads at start, or -1. */
function autolinkEnd(source: string, start: number): number {
  const autolink = /<([A-Za-z][A-Za-z\d+.-]*):(?=[\p{L}\p{N}]|\/\/[\p{L}\p{N}])[^\s<>]*>/uy;
  autolink.lastIndex = start;
  const match = autolink.exec(source);
  return match && AUTOLINK_SCHEMES.has(match[1].toLowerCase()) ? autolink.lastIndex : -1;
}

/** Where text Pandoc may read around a citation, in a span the scanner reads
 * as a tag, ends: -1 for a comment or an autolink Pandoc keeps whole, and
 * the opening tag's end for a verbatim block, whose body Pandoc keeps raw. */
function tagAsTextEnd(source: string, start: number, end: number): number {
  const span = source.slice(start, end);
  if (!/^<(?!!--)(?:\/?\p{L}|[!?])/u.test(span)) return -1;
  const autolink = /^<([A-Za-z][A-Za-z\d+.-]*):[^\s<>]*>$/.exec(span);
  if (autolink && AUTOLINK_SCHEMES.has(autolink[1].toLowerCase())) return -1;
  return /^<(?:pre|script|style|textarea)(?=[\s/>])/i.test(span) ? Math.min(end, tagClose(source, start)) : end;
}

function dropProseAttributes(source: string): string {
  const indented = indentedCodeRanges(source, []);
  let markdown = "", codeEnd = -1, tickEnd = -1, imageEnd = -1, referenceImage = -1, referenceEnd = -1, syntaxEnd = -1, tagEnd = -1, linkEnd = -1;
  const brackets: { image: boolean; start: number }[] = [];
  for (let i = 0; i < source.length;) {
    const char = source[i];
    if (char === "\\") { markdown += source.slice(i, i + 2); i += 2; continue; }
    // Pandoc may read what the scanner takes for a tag as text, as in
    // <a @a#b>, so a citation in one is checked too.
    const inTag = char === "@" && i < tagEnd;
    // A backtick in a URL, citation or HTML tag is data, not a code opener.
    if ((i >= syntaxEnd || inTag) && (char === "<" || char === "@")) {
      const end = nonCodeSyntaxEnd(source, i, false);
      if (!inTag) {
        syntaxEnd = end;
        if (char === "<") {
          tagEnd = tagAsTextEnd(source, i, end);
          if (/^<(?:[A-Za-z][A-Za-z\d+.-]*:|[^\s<>]+@)[^\s<>]*>$/.test(source.slice(i, end))) linkEnd = end;
        }
      }
      // natbib and biblatex print a citation key as TeX. A citation with a
      // key outside letters, digits and "_:./-" becomes text: each symbol is
      // escaped, and a backslash before a letter is doubled, so no TeX
      // command forms. Keys such as doi:10.1038/x stay for citeproc.
      const key = source.slice(i + 1, end).replace(/^\{([\s\S]*)\}$/, "$1");
      if (char === "@" && key && /[^\p{L}\p{N}_:./-]/u.test(key)) {
        markdown += source.slice(i, end).replace(/\\[!-\/:-@[-`{-~]|[!-\/:-@[-`{-~]/g, text => text.length > 1 ? text : `\\${text}`);
        i = end;
        continue;
      }
    }
    if (char === "`") {
      if (i < syntaxEnd) { markdown += char; i++; continue; }
      // A link definition's region holds lines Pandoc may read as paragraph
      // text, so a backtick there may close code.
      if (i < referenceEnd) { markdown += char; tickEnd = ++i; continue; }
      const delimiter = /^`+/.exec(source.slice(i))![0];
      const runs = /`+|\n[ \t]*\n/g;
      runs.lastIndex = i + delimiter.length;
      let close: RegExpExecArray | null;
      do { close = runs.exec(source); } while (close && close[0][0] === "`" && close[0].length !== delimiter.length);
      if (close && close[0][0] === "`") {
        markdown += source.slice(i, close.index + delimiter.length);
        i = codeEnd = close.index + delimiter.length;
      } else { markdown += delimiter; i += delimiter.length; }
      continue;
    }
    // The math filter escaped every dollar that does not pair as math.
    if (char === "$") {
      const delimiter = source[i + 1] === "$" ? "$$" : "$";
      let end = i + delimiter.length;
      while (end < source.length && !source.startsWith(delimiter, end)) end += source[end] === "\\" ? 2 : 1;
      end = Math.min(source.length, end + delimiter.length);
      markdown += source.slice(i, end);
      i = end;
      continue;
    }
    if (char === "[") brackets.push({ image: source[i - 1] === "!" || i === referenceImage, start: i });
    const bracket = char === "]" ? brackets.pop() : undefined;
    // A footnote is not a link definition, and a link definition ends after
    // its URL, title and attribute lines.
    if (bracket && source[bracket.start + 1] !== "^" && source[i + 1] === ":"
      && REFERENCE_PREFIX.test(source.slice(source.lastIndexOf("\n", bracket.start - 1) + 1, bracket.start))) {
      referenceEnd = referenceDefinitionEnd(source, i + 2);
    }
    if (source.startsWith("](", i)) {
      syntaxEnd = Math.max(syntaxEnd, nonCodeSyntaxEnd(source, i));
      linkEnd = syntaxEnd;
      if (bracket?.image) imageEnd = syntaxEnd;
    } else if (bracket?.image) {
      if (source[i + 1] === "[") referenceImage = i + 1;
      else imageEnd = i + 1;
    }
    // Pandoc passes code with a raw attribute to the writer as raw TeX;
    // escaped, the attribute prints as text, as the whole package prints it.
    if (char === "{" && (i === codeEnd || i === tickEnd) && /^\{[ \t]*=/.test(source.slice(i, i + 80))) { markdown += "\\{"; i++; continue; }
    if (char === "{") {
      const lineStart = source.lastIndexOf("\n", i - 1) + 1;
      const lineEnd = (source.indexOf("\n", i) + 1 || source.length + 1) - 1;
      const nextEnd = (source.indexOf("\n", lineEnd + 1) + 1 || source.length + 1) - 1;
      // Reference definitions carry image attributes too, even when the
      // image using the definition appears later in the document.
      const reference = i < referenceEnd;
      const rewritten = attributesWithoutPairs(source, i, i === imageEnd || reference);
      const endsLine = rewritten && /^[ \t]*(?:\n|$)/.test(source.slice(rewritten.end, rewritten.end + 80));
      // Spans and code take attributes; a heading takes them at its end; a
      // div takes them on its opening fence.
      if (rewritten && ((i === linkEnd && !indented.some(range => range.start <= i && i < range.end)) || i === imageEnd || reference || source[i - 1] === "]" || i === codeEnd || DIV_OPENER.test(source.slice(lineStart, i))
        || (endsLine && (HEADING_LINE.test(source.slice(lineStart, lineEnd)) || SETEXT_LINE.test(source.slice(lineEnd + 1, nextEnd)))))) {
        markdown += rewritten.text;
        i = rewritten.end;
        continue;
      }
    }
    markdown += char;
    i++;
  }
  return markdown;
}

// A quote marker needs no space after it, as in ">>---"; a list marker does.
const CONTAINER_LEAD = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)))*[ \t]*/;
// A definition marker or any list marker Pandoc reads may open a YAML block
// too: "#.", "a)", "iv.", "(@x)" and the rest. So may any text that ends in
// ">": an HTML block, its close tag, a comment or a tag's last line, after
// which Pandoc starts a new block. The first group holds only the markers,
// the second that text.
const OPENER_PREFIX = String.raw`(?:[ \t]*(?:>|(?:[-+*:~]|\(?(?:\d+|#|[A-Za-z]|[ivxlcdmIVXLCDM]{2,}|@[\w-]*)[.)])(?=[ \t]|$)))*[ \t]*`;
const METADATA_OPENER = new RegExp(`^(${OPENER_PREFIX})(.*>)?[ \\t]*---[ \\t]*$`);
// A grid table may start after any of those markers too.
const GRID_LEAD = new RegExp(`^${OPENER_PREFIX}`);

/** What a YAML block may need the filter for. The YAML reader in plain
 * `pandoc` also breaks lines at U+0085, U+2028 and U+2029; this one does not. */
const METADATA_SYNTAX = /[\\$`{@^~\u0085\u2028\u2029]/;

/** Plain `pandoc` reads a later block as metadata when it holds a YAML map,
 * and stops on one it cannot read. A block of plain text is neither. */
function readAsMetadata(yaml: string): boolean {
  if (METADATA_SYNTAX.test(yaml)) return true;
  const doc = parseDocument(yaml, { uniqueKeys: false });
  return doc.errors.length > 0 || isMap(doc.contents);
}

/** Plain `pandoc` also reads a YAML block after the first, in a quote, list
 * or div too: a "---" line at a block start with text next. The whole
 * package reads it as text, and so does the copy: a blank line after the
 * opener makes it a rule. Any such block changes, since plain preamble keys
 * such as header-includes or geometry halt a copy rendered alone too. */
function laterMetadataAsText(source: string): string {
  const fences = pandocCodeFences(source);
  const lines = source.split("\n");
  const markdown: string[] = [];
  let start = 0, markup = false;
  for (const [index, line] of lines.entries()) {
    markdown.push(line);
    markup ||= line.includes("<");
    const opener = METADATA_OPENER.exec(line);
    const inFence = fences.some(fence => fence.start <= start && start < fence.end);
    start += line.length + 1;
    if (inFence) continue;
    if (!opener) {
      const row = gridMetadataBreak(lines, index);
      if (row !== undefined) markdown.push(row);
      continue;
    }
    // A ">" ends markup only after a "<" opened it, so paragraph text such
    // as "a>---" with no "<" before it underlines a heading. Bare ">"s are
    // quote markers.
    if (!markup && /[^\s>]/.test(opener[2] ?? "")) continue;
    const content = (at: number): string => (lines[at] ?? "").replace(CONTAINER_LEAD, "");
    // After paragraph text, "---" underlines a heading, and a blank line
    // after the heading changes nothing.
    if (!/[^ \t]/.test(content(index + 1))) continue;
    let stop = index + 1;
    while (stop < lines.length && !/^(?:---|\.\.\.)[ \t]*$/.test(content(stop))) stop++;
    if (stop < lines.length && readAsMetadata(lines.slice(index + 1, stop).join("\n"))) {
      // Only the markers' ">" opens a quote; the text's would open a new one.
      markdown.push(opener[1].replace(/[^\s>]/g, " ").trimEnd());
    }
  }
  return markdown.join("\n");
}

const GRID_BORDER = /^\+(?:[-=:]+\+)+[ \t]*$/;

/** Pandoc expands each tab to a stop of 4, counting code points, before it
 * reads a grid table. */
function expandTabs(line: string): string {
  let expanded = "", count = 0;
  for (const char of line) {
    const text = char === "\t" ? " ".repeat(4 - count % 4) : char;
    expanded += text;
    count += char === "\t" ? text.length : 1;
  }
  return expanded;
}

// Pandoc's grid table reader gives each character doclayout's width: none
// for a mark, format or control character, two for an East Asian wide or
// fullwidth one, one for any other, with no cluster rules. An unassigned or
// private-use code point takes the width of a range around it. These ranges
// match Pandoc 3.12.1 at every code point, whatever Unicode the runtime knows.
const ZERO_WIDTH = /[\u0000-\u001F\u007F-\u009F\u00AD\u0300-\u036F\u0483-\u0489\u0591-\u05BD\u05BF\u05C1\u05C2\u05C4\u05C5\u05C7-\u05CF\u0600-\u0605\u0610-\u061A\u061C\u064B-\u065F\u0670\u06D6-\u06DD\u06DF-\u06E4\u06E7\u06E8\u06EA-\u06ED\u070F\u0711\u0730-\u074C\u07A6-\u07B0\u07EB-\u07F3\u07FD\u0816-\u0819\u081B-\u0823\u0825-\u0827\u0829-\u082F\u0859-\u085D\u0890-\u089F\u08CA-\u0902\u093A\u093C\u0941-\u0948\u094D\u0951-\u0957\u0962\u0963\u0981\u09BC\u09C1-\u09C4\u09CD\u09E2\u09E3\u09FE-\u0A02\u0A3C\u0A3D\u0A41-\u0A58\u0A70\u0A71\u0A75\u0A81\u0A82\u0ABC\u0AC1-\u0AC8\u0ACD-\u0ACF\u0AE2-\u0AE5\u0AFA-\u0B01\u0B3C\u0B3F\u0B41-\u0B46\u0B4D-\u0B56\u0B62-\u0B65\u0B80-\u0B82\u0BC0\u0BCD\u0C00\u0C04\u0C3A-\u0C3C\u0C3E-\u0C40\u0C45-\u0C56\u0C62\u0C63\u0C81\u0CBC\u0CBF\u0CC6\u0CCC-\u0CD4\u0CE2-\u0CE5\u0D00\u0D01\u0D3B\u0D3C\u0D41-\u0D45\u0D4D\u0D62-\u0D65\u0D81\u0DCA-\u0DCE\u0DD2-\u0DD7\u0E31\u0E34-\u0E3A\u0E47-\u0E4E\u0EB1\u0EB4-\u0EBC\u0EC8-\u0ECF\u0F18\u0F19\u0F35\u0F37\u0F39\u0F71-\u0F7E\u0F80-\u0F84\u0F86\u0F87\u0F8D-\u0FBD\u0FC6\u102D-\u1030\u1032-\u1037\u1039\u103A\u103D\u103E\u1058\u1059\u105E-\u1060\u1071-\u1074\u1082\u1085\u1086\u108D\u109D\u135D-\u135F\u1712-\u1714\u1732\u1733\u1752-\u175F\u1772-\u177F\u17B4\u17B5\u17B7-\u17BD\u17C6\u17C9-\u17D3\u17DD-\u17DF\u180B-\u180F\u1885\u1886\u18A9\u1920-\u1922\u1927\u1928\u1932\u1939-\u193F\u1A17\u1A18\u1A1B-\u1A1D\u1A56\u1A58-\u1A60\u1A62\u1A65-\u1A6C\u1A73-\u1A7F\u1AB0-\u1B03\u1B34\u1B36-\u1B3A\u1B3C\u1B42\u1B6B-\u1B73\u1B80\u1B81\u1BA2-\u1BA5\u1BA8\u1BA9\u1BAB-\u1BAD\u1BE6\u1BE8\u1BE9\u1BED\u1BEF-\u1BF1\u1C2C-\u1C33\u1C36-\u1C3A\u1CD0-\u1CD2\u1CD4-\u1CE0\u1CE2-\u1CE8\u1CED\u1CF4\u1CF8\u1CF9\u1DC0-\u1DFF\u200B-\u200F\u202A-\u202E\u2060-\u206F\u20D0-\u20FF\u2CEF-\u2CF1\u2D7F\u2DE0-\u2DFF\u302A-\u302D\u3097-\u309A\uA66F-\uA672\uA674-\uA67D\uA69E\uA69F\uA6F0\uA6F1\uA802\uA806\uA80B\uA825\uA826\uA82C-\uA82F\uA8C4-\uA8CD\uA8E0-\uA8F1\uA8FF\uA926-\uA92D\uA947-\uA951\uA980-\uA982\uA9B3\uA9B6-\uA9B9\uA9BC\uA9BD\uA9E5\uAA29-\uAA2E\uAA31\uAA32\uAA35-\uAA3F\uAA43\uAA4C\uAA7C\uAAB0\uAAB2-\uAAB4\uAAB7\uAAB8\uAABE\uAABF\uAAC1\uAAEC\uAAED\uAAF6-\uAB00\uABE5\uABE8\uABED-\uABEF\uFB1E\uFE00-\uFE0F\uFE20-\uFE2F\uFEFF\uFF00\uFFF9-\uFFFB\u{101FD}-\u{1027F}\u{102E0}\u{10376}-\u{1037F}\u{10A01}-\u{10A0F}\u{10A38}-\u{10A3F}\u{10AE5}-\u{10AEA}\u{10D24}-\u{10D2F}\u{10D69}-\u{10D6D}\u{10EAB}\u{10EAC}\u{10EFA}-\u{10EFF}\u{10F46}-\u{10F50}\u{10F82}-\u{10F85}\u{11001}\u{11038}-\u{11046}\u{11070}\u{11073}\u{11074}\u{1107F}-\u{11081}\u{110B3}-\u{110B6}\u{110B9}\u{110BA}\u{110BD}\u{110C2}-\u{110CF}\u{11100}-\u{11102}\u{11127}-\u{1112B}\u{1112D}-\u{11135}\u{11173}\u{11180}\u{11181}\u{111B6}-\u{111BE}\u{111C9}-\u{111CC}\u{111CF}\u{1122F}-\u{11231}\u{11234}\u{11236}\u{11237}\u{1123E}\u{11241}-\u{1127F}\u{112DF}\u{112E3}-\u{112EF}\u{11300}\u{11301}\u{1133B}\u{1133C}\u{11340}\u{11366}-\u{1137F}\u{113BB}-\u{113C1}\u{113CE}\u{113D0}\u{113D2}\u{113E1}-\u{113FF}\u{11438}-\u{1143F}\u{11442}-\u{11444}\u{11446}\u{1145E}\u{114B3}-\u{114B8}\u{114BA}\u{114BF}\u{114C0}\u{114C2}\u{114C3}\u{115B2}-\u{115B7}\u{115BC}\u{115BD}\u{115BF}\u{115C0}\u{115DC}-\u{115FF}\u{11633}-\u{1163A}\u{1163D}\u{1163F}\u{11640}\u{116AB}\u{116AD}\u{116B0}-\u{116B5}\u{116B7}\u{1171D}\u{1171F}\u{11722}-\u{11725}\u{11727}-\u{1172F}\u{1182F}-\u{11837}\u{11839}\u{1183A}\u{1193B}\u{1193C}\u{1193E}\u{11943}\u{119D4}-\u{119DB}\u{119E0}\u{11A01}-\u{11A0A}\u{11A33}-\u{11A38}\u{11A3B}-\u{11A3E}\u{11A47}-\u{11A4F}\u{11A51}-\u{11A56}\u{11A59}-\u{11A5B}\u{11A8A}-\u{11A96}\u{11A98}\u{11A99}\u{11B60}\u{11B62}-\u{11B64}\u{11B66}\u{11C30}-\u{11C3D}\u{11C3F}\u{11C92}-\u{11CA8}\u{11CAA}-\u{11CB0}\u{11CB2}\u{11CB3}\u{11CB5}-\u{11CFF}\u{11D31}-\u{11D45}\u{11D47}-\u{11D4F}\u{11D90}-\u{11D92}\u{11D95}\u{11D97}\u{11EF3}\u{11EF4}\u{11F00}\u{11F01}\u{11F36}-\u{11F3D}\u{11F40}\u{11F42}\u{11F5A}-\u{11FAF}\u{13430}-\u{13440}\u{13447}-\u{1345F}\u{1611E}-\u{16129}\u{1612D}-\u{1612F}\u{16AF0}-\u{16AF4}\u{16B30}-\u{16B36}\u{16F4F}\u{16F8F}-\u{16F92}\u{16FE4}-\u{16FEF}\u{1BC9D}\u{1BC9E}\u{1BCA0}-\u{1CBFF}\u{1CF00}-\u{1CF4F}\u{1D167}-\u{1D169}\u{1D173}-\u{1D182}\u{1D185}-\u{1D18B}\u{1D1AA}-\u{1D1AD}\u{1D242}-\u{1D244}\u{1DA00}-\u{1DA36}\u{1DA3B}-\u{1DA6C}\u{1DA75}\u{1DA84}\u{1DA9B}-\u{1DEFF}\u{1E000}-\u{1E02F}\u{1E08F}-\u{1E0FF}\u{1E130}-\u{1E136}\u{1E2AE}-\u{1E2BF}\u{1E2EC}-\u{1E2EF}\u{1E4EC}-\u{1E4EF}\u{1E5EE}\u{1E5EF}\u{1E6E3}\u{1E6E6}\u{1E6EE}\u{1E6EF}\u{1E6F5}-\u{1E6FD}\u{1E8D0}-\u{1E8FF}\u{1E944}-\u{1E94A}\u{E0001}-\u{EFFFF}]/u;
const WIDE = /[\u1100-\u115F\u231A\u231B\u2329\u232A\u23E9-\u23EC\u23F0\u23F3\u25FD\u25FE\u2614\u2615\u2630-\u2637\u2648-\u2653\u267F\u268A-\u268F\u2693\u26A1\u26AA\u26AB\u26BD\u26BE\u26C4\u26C5\u26CE\u26D4\u26EA\u26F2\u26F3\u26F5\u26FA\u26FD\u2705\u270A\u270B\u2728\u274C\u274E\u2753-\u2755\u2757\u2795-\u2797\u27B0\u27BF\u2B1B\u2B1C\u2B50\u2B55\u2E80-\u3029\u302E-\u303E\u3040-\u3096\u309B-\u3247\u3250-\uA4CF\uA960-\uA97F\uAC00-\uD7AF\uF900-\uFAFF\uFE10-\uFE1F\uFE30-\uFE6F\uFF01-\uFF60\uFFE0-\uFFE7\u{16FE0}-\u{16FE3}\u{16FF0}-\u{1BBFF}\u{1D300}-\u{1D376}\u{1F004}\u{1F0CF}\u{1F0D0}\u{1F18E}\u{1F191}-\u{1F19A}\u{1F200}-\u{1F320}\u{1F32D}-\u{1F335}\u{1F337}-\u{1F37C}\u{1F37E}-\u{1F393}\u{1F3A0}-\u{1F3CA}\u{1F3CF}-\u{1F3D3}\u{1F3E0}-\u{1F3F0}\u{1F3F4}\u{1F3F8}-\u{1F43E}\u{1F440}\u{1F442}-\u{1F4FC}\u{1F4FF}-\u{1F53D}\u{1F54B}-\u{1F54E}\u{1F550}-\u{1F567}\u{1F57A}\u{1F595}\u{1F596}\u{1F5A4}\u{1F5FB}-\u{1F64F}\u{1F680}-\u{1F6C5}\u{1F6CC}\u{1F6D0}-\u{1F6D2}\u{1F6D5}-\u{1F6DF}\u{1F6EB}-\u{1F6EF}\u{1F6F4}-\u{1F6FF}\u{1F7E0}-\u{1F7FF}\u{1F90C}-\u{1F93A}\u{1F93C}-\u{1F945}\u{1F947}-\u{1F9FF}\u{1FA70}-\u{1FAFF}\u{20000}-\u{E0000}]/u;

/** A line's display columns: a wide character's second column holds "",
 * and a zero-width one joins the column before it. */
function displayColumns(line: string): string[] {
  if (/^[ -~]*$/.test(line)) return line.split("");
  const columns: string[] = [];
  for (const char of line) {
    if (columns.length && ZERO_WIDTH.test(char)) columns[columns.length - 1] += char;
    else columns.push(char, ...WIDE.test(char) ? [""] : []);
  }
  return columns;
}

/** Plain `pandoc` reads each grid table cell as blocks, a YAML block too.
 * When a cell in this row opens one, a row blank but for this row's edges
 * and quote markers follows, so the cell's "---" is a rule. Each row is cut
 * at its own "|" or "+", so a cell may span columns or rows, and its opener
 * may sit on a separator part of the way across. Rows are measured in
 * display columns, as Pandoc measures them. */
function gridMetadataBreak(lines: string[], index: number): string | undefined {
  const plain = expandTabs(lines[index]);
  const start = GRID_LEAD.exec(plain)![0].length;
  if (!/[|+]/.test(plain[start] ?? "") || GRID_BORDER.test(plain.slice(start))) return undefined;
  const rows = new Map<number, string[]>();
  const row = (at: number): string[] => {
    if (!rows.has(at)) rows.set(at, displayColumns(expandTabs(lines[at] ?? "")));
    return rows.get(at)!;
  };
  const text = (at: number, from: number, to?: number): string => row(at).slice(from, to).join("");
  const lead = (at: number): number => GRID_LEAD.exec(text(at, 0))![0].length;
  const line = row(index);
  // Up through rows and separators part of the way across to a border.
  let border = index - 1;
  while (border >= 0 && /[|+]/.test(row(border)[lead(border)] ?? "") && !GRID_BORDER.test(text(border, lead(border)))) border--;
  if (border < 0 || !GRID_BORDER.test(text(border, lead(border)))) return undefined;
  // A cell's edge is a "|" or "+" under a "+" above it, not one in its text.
  // A zero-width character after an edge joins its column, so only the
  // column's first character counts; a cell that opens with one before
  // "---" gets a blank row it may not need.
  const corners = new Set<number>();
  for (let at = border; at < index; at++) {
    if (row(at)[lead(at)] === "+") row(at).forEach((char, column) => { if (char[0] === "+") corners.add(column); });
  }
  const edges = line.flatMap((char, at) => /^[|+]/.test(char) && at >= lead(index) && corners.has(at) ? [at] : []);
  const kept = new Set<number>(edges);
  for (let at = 0; at < lead(index); at++) if (line[at] === ">") kept.add(at);
  let hit = false;
  for (const [column, from] of edges.slice(0, -1).entries()) {
    const to = edges[column + 1];
    const cell = (at: number): string => text(at, from + 1, to);
    // The cell goes on while both its edges do, to a separator across it.
    const inCell = (at: number): boolean => /[|+]/.test(row(at)[from] ?? "") && /[|+]/.test(row(at)[to] ?? "")
      && !(row(at)[from] === "+" && row(at)[to] === "+" && /^[-=:]+$/.test(cell(at)));
    const opener = METADATA_OPENER.exec(cell(index));
    if (!opener || !inCell(index) || !inCell(index + 1) || !/[^ \t]/.test(cell(index + 1))) continue;
    let stop = index + 1;
    while (inCell(stop) && !/^[ \t]*(?:---|\.\.\.)[ \t]*$/.test(cell(stop))) stop++;
    const body = lines.slice(index + 1, stop).map((_, offset) => cell(index + 1 + offset)).join("\n");
    if (!inCell(stop) || !readAsMetadata(body)) continue;
    hit = true;
    for (let at = 0; at < opener[1].length; at++) if (opener[1][at] === ">") kept.add(from + 1 + at);
  }
  if (!hit) return undefined;
  // The row keeps the line's own lead, tabs too, then a "|" at each of this
  // row's edges.
  const own = GRID_LEAD.exec(lines[index])![0];
  return (own.replace(/[^\s>]/g, " ") + line.slice(lead(index)).map((char, at) => kept.has(at + lead(index)) ? char[0].replace("+", "|") : " ").join("")).trimEnd();
}

/** Rendered alone, a copy's header-includes or highlighting-macros text
 * lands before \begin{document} and halts LaTeX, so it prints atop the body
 * instead, after any include-before text. Pandoc applies "<<" merge keys, so
 * each map at any depth, block or flow, keeps one include-before key. */
function headerIncludesInBody(yaml: string, doc: Yaml.Document): string {
  const range = (node: unknown): [number, number, number] | undefined =>
    (node as { range?: [number, number, number] } | null)?.range ?? undefined;
  // Each item keeps its value's anchor, since an alias elsewhere may name
  // it, and an alias item stands for the text it names.
  const texts = (node: unknown, anchored = true): string[] => {
    if (isAlias(node)) return texts(node.resolve(doc), false);
    const anchor = anchored ? (node as { anchor?: string } | null)?.anchor : undefined;
    const own = anchor && /^[^\s,[\]{}]+$/.test(anchor) ? `&${anchor} ` : "";
    if (isSeq(node)) {
      const list = node.items.flatMap(item => texts(item, anchored));
      return own ? [`${own}[${list.join(", ")}]`] : list;
    }
    const text = isScalar(node) ? node.value == null ? undefined : typeof node.value === "string" ? node.value : String(node.source ?? node.value)
      : node == null ? undefined : String(node);
    return text === undefined ? own ? [`${own}""`] : [] : [`${own}${JSON.stringify(text)}`];
  };
  let edits: { start: number; end: number; text: string }[] = [];
  // A rewritten value replaces any edit inside it.
  const edit = (start: number, end: number, text: string) => {
    edits = edits.filter(other => other.end <= start || other.start >= end);
    edits.push({ start, end, text });
  };
  const visit = (node: unknown): void => {
    if (isSeq(node)) node.items.forEach(visit);
    if (!isMap(node)) return;
    node.items.forEach(pair => visit(pair.value));
    const keys = node.items.flatMap(pair => isScalar(pair.key) && pair.key.range
      && ["include-before", "header-includes", "highlighting-macros"].includes(String(pair.key.value)) ? [{ pair, key: pair.key, at: pair.key.range }] : []);
    const before = keys.filter(({ key }) => key.value === "include-before");
    if (before.length === keys.length) return;
    // With an anchor among them, the first key keeps the list, so each
    // anchor still comes before any alias to it.
    const anchored = keys.some(({ pair }) => (pair.value as { anchor?: string } | null)?.anchor);
    const kept = (anchored ? keys[0] : before[0]) ?? keys[0], target = range(kept.pair.value);
    for (const { key, at } of keys) if (key.value !== "include-before" && (key === kept.key || !target)) edit(at[0], at[1], "include-before");
    if (!target || keys.length === 1) return;
    const merged = [...before, ...keys.filter(entry => !before.includes(entry))].flatMap(({ pair }) => texts(pair.value));
    // The kept value's anchor and tag go with it into the list.
    const props = kept.pair.value as { anchor?: string; tag?: string };
    const from = props.anchor || props.tag ? yaml.indexOf(":", kept.at[1]) + 1 : target[0];
    // An empty value may sit right before a comment, which needs a space.
    edit(from, target[1], `${yaml[from - 1] === ":" ? " " : ""}[${merged.join(", ")}]${yaml[target[1] - 1] === "\n" ? "\n" : yaml[target[1]] === "#" ? " " : ""}`);
    for (const { pair, at } of keys) if (pair !== kept.pair) {
      const valueEnd = (range(pair.value) ?? at)[node.flow ? 1 : 2];
      if (node.flow) {
        // A flow pair goes with the comma after it, or before it once past
        // the kept pair, so no two cuts overlap.
        const index = node.items.indexOf(pair), next = node.items[index + 1], previous = node.items[index - 1];
        if (index < node.items.indexOf(kept.pair)) edit(at[0], range(next.key)?.[0] ?? valueEnd, "");
        else edit(range(previous.value)?.[1] ?? range(previous.key)?.[1] ?? at[0], valueEnd, "");
      } else {
        const lineStart = yaml.lastIndexOf("\n", at[0] - 1) + 1;
        const lineEnd = yaml[valueEnd - 1] === "\n" ? valueEnd : (yaml.indexOf("\n", valueEnd) + 1 || yaml.length + 1) - 1;
        edit(/[^ \t]/.test(yaml.slice(lineStart, at[0])) ? at[0] : lineStart, lineEnd, "");
      }
    }
  };
  visit(doc.contents);
  // An empty flow value is a point at the next pair's cut, which goes first.
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start || b.end - a.end)) yaml = yaml.slice(0, start) + text + yaml.slice(end);
  // Pandoc reads no metadata block whose first line is blank, which an
  // empty first key leaves behind.
  return yaml.replace(/^(?:[ \t]*\n)+/, "");
}

const NOTE_DEFINITION = /^ {0,3}\[\^([^\]\s]+)\]:/;

/** Rendered alone, without the filter, LaTeX halts on a code block in a
 * note referenced from a heading, and on any note there of more than one
 * paragraph. So each indented code block in a note definition prints as one
 * line of code per line, as the filter prints it, and a note a heading
 * references joins its paragraphs with line breaks. */
function noteCodeAsLines(source: string): string {
  if (!new RegExp(NOTE_DEFINITION.source, "m").test(source)) return source;
  const fences = pandocCodeFences(source);
  const lines = source.split("\n"), starts = [0];
  for (const line of lines) starts.push(starts.at(-1)! + line.length + 1);
  const blank = (at: number): boolean => /^[ \t]*$/.test(lines[at] ?? "");
  const code = (at: number): boolean => columns(/^[ \t]*/.exec(lines[at])![0]) >= 8;
  const inFence = (at: number): boolean => fences.some(fence => fence.start <= starts[at] && starts[at] < fence.end);
  const body = (line: string): string => line.slice(TABLE_LEAD.exec(line)![0].length);
  const headed = new Set(lines.flatMap((line, at) => !inFence(at) && (/^#{1,6}(?:[ \t]|$)/.test(body(line))
    || (!blank(at) && !NOTE_DEFINITION.test(line) && /^(?:=+|-+)[ \t]*$/.test(body(lines[at + 1] ?? "")))) ? [...line.matchAll(/\[\^([^\]\s]+)\]/g)].map(match => match[1]) : []));
  const out: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    out.push(lines[index]);
    const label = NOTE_DEFINITION.exec(lines[index])?.[1];
    if (label === undefined || inFence(index)) continue;
    // Lazy lines continue a definition; after a blank line, indented ones do.
    let end = index + 1, last = index;
    for (; end < lines.length && (blank(end) || (blank(end - 1) ? /^(?: {4}|\t)/.test(lines[end]) : !NOTE_DEFINITION.test(lines[end]))); end++) if (!blank(end)) last = end;
    const joined = headed.has(label);
    // A link definition, or an HTML block that hides its text, is hidden
    // only where a block starts, so the blank lines around it stay.
    let apart = false;
    for (let at = index + 1; at < end; at++) {
      if (blank(at)) { if (!joined || at > last) out.push(lines[at]); continue; }
      if (joined && blank(at - 1)) {
        const hides = /^(?: {4}|\t) {0,3}(?:(?:>|[-+*][ \t]|\d{1,9}[.)][ \t])[ \t]*)*(?:\[[^\]]+\]:|<(?:[!?]|(?:script|style|textarea|pre)\b))/i.test(lines[at]);
        if (hides || apart || /^(?: {4}|\t) {0,3}\[[^\]]+\]:/.test(out[out.length - 1])) out.push("");
        else if (!out[out.length - 1].endsWith("\\")) out[out.length - 1] += "\\";
        apart = hides;
      }
      // A definition's first block may start on the line after its label.
      if (!(blank(at - 1) || (at === index + 1 && /\]:[ \t]*$/.test(lines[index]))) || !code(at)) { out.push(lines[at]); continue; }
      let stop = at + 1;
      for (let next = stop; next < end && (blank(next) || code(next)); next++) if (!blank(next)) stop = next + 1;
      const text = lines.slice(at, stop).map(line => line.replace(/^(?: {4}|\t)/, "").replace(/^(?: {4}|\t)/, ""));
      out.push(...text.map((line, row) => {
        const ticks = "`".repeat(Math.max(0, ...(line.match(/`+/g) ?? []).map(run => run.length)) + 1);
        const pad = /^`|`$/.test(line) ? " " : "";
        return `    ${line.trim() ? `${ticks}${pad}${line}${pad}${ticks}` : ""}${row < text.length - 1 ? "\\" : ""}`;
      }));
      at = stop - 1;
    }
    index = end - 1;
  }
  return out.join("\n");
}

/** Plain `pandoc` cuts a simple, multiline or grid table row at fixed
 * columns, through a code span the filter keeps whole or an escape it adds,
 * so a copy rendered alone reads each such table as prose. Every table
 * Pandoc reads has a row right under one of its dashed lines, in any
 * container, so a dashed line starts with an escape unless the line under it
 * is blank at its quote depth. A ">" line deeper than that quote is text to
 * Pandoc. A dashed line after a blank line also keeps its bytes when no later
 * dashed line can close a table, and a grid table rule always takes an
 * escape. So a setext heading or rule with text right under it prints as
 * text in a copy rendered alone. The line under a heading underline or rule
 * starts a new block, which a paragraph line cannot be: a link or note
 * definition there would print as text. So a blank line at the rule's quote
 * depth, or the next line's if that is less, follows each escaped dashed
 * line. */
function columnTablesAsProse(source: string, apart: boolean): string {
  let fences: { start: number; end: number }[] | undefined;
  const lines = source.split("\n");
  const blank = (at: number): boolean => /^[ \t>]*$/.test(lines[at] ?? "");
  const quotes = (text: string): number => (text.match(/>/g) ?? []).length;
  // Pandoc reads a line of dash runs as a dashed line, whatever list marker
  // its first dash could also be, so the lead is the shortest one before them.
  // A scan from the end keeps a long line linear.
  const bare = (line: string): string | undefined => {
    let at = line.length;
    while (at > 0 && /[- \t]/.test(line[at - 1])) at--;
    const dash = line.indexOf("-", at), lead = line.slice(0, dash);
    return dash >= 0 && (!lead || /[ \t>]$/.test(lead)) && TABLE_LEAD.exec(lead)![0] === lead ? lead : undefined;
  };
  let last = -1;
  lines.forEach((line, at) => { if (bare(line) !== undefined) last = at; });
  const cut = (at: number): number => {
    const lead = TABLE_LEAD.exec(lines[at])![0];
    if (/^\+[-=:]+(?:\+[-=:]*)*[ \t]*$/.test(lines[at].slice(lead.length))) return lead.length;
    const own = bare(lines[at]);
    // Five spaces after a list or definition marker start code in its item,
    // and with no item the marker is text: no table rule either way.
    if (own === undefined || /(?:[+*~.)]|(?<!\]):) {5,}$/.test(own)) return -1;
    const empty = (line: number): boolean => blank(line) && quotes(lines[line] ?? "") <= quotes(own);
    if (at + 1 >= lines.length || empty(at + 1)) return -1;
    return !empty(at - 1) || at < last ? own.length : -1;
  };
  let start = 0;
  return lines.map((line, index) => {
    const at = start;
    start += line.length + 1;
    const escape = cut(index);
    if (escape < 0) return line;
    fences ??= pandocCodeFences(source);
    if (fences.some(fence => fence.start <= at && at < fence.end)) return line;
    const own = bare(line), escaped = `${line.slice(0, escape)}\\${line.slice(escape)}`;
    if (own === undefined || !apart) return escaped;
    // A next line outside the rule's quote leaves it, as in the note.
    let end = 0;
    for (let depth = Math.min(quotes(own), quotes(/^[ \t>]*/.exec(lines[index + 1])![0])); depth > 0; depth--) end = own.indexOf(">", end) + 1;
    return `${escaped}\n${own.slice(0, end).replace(/[^ \t>]/g, " ")}`;
  }).join("\n");
}

/** Note code as lines and column tables as prose. A blank line the table
 * rule adds in a note a heading references would start a second paragraph,
 * so that note joins its paragraphs again. A YAML value adds no blank line:
 * Obsidian hides nothing in it, and LaTeX halts on a paragraph break in a
 * title. */
function aloneText(source: string, apart = true): string {
  const lined = noteCodeAsLines(source), ruled = columnTablesAsProse(lined, apart);
  return ruled === lined ? ruled : noteCodeAsLines(ruled);
}

const BLOCK_HTML = /^<(?:(style)|(script|pre|textarea)|\/?(address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul))(?=[\s/>]|$)|^<(!--|\?|!\[CDATA\[|![A-Za-z])/i;

/** CommonMark, like Obsidian, lets a block quote, a list, a fence, a heading,
 * a rule, a footnote or an HTML block interrupt a paragraph. Pandoc's reader
 * continues the paragraph through most of them, so a link definition the
 * note hides there would print as text. A blank line at the shared quote
 * depth starts the block in Pandoc too. Pandoc already lets a backtick
 * fence, and a list inside a list, interrupt a paragraph. It reads a
 * comment, script, pre or other raw HTML block in a paragraph inline, with
 * the same text, so the line after that block takes the blank line instead.
 * Code, HTML blocks and display math keep their lines. */
function pandocBlockBreaks(source: string): string {
  const out: string[] = [];
  let at = 0;
  // A paragraph is open at quote depth `depth`; `joined`: Pandoc's paragraph
  // is still open after an HTML block that closed CommonMark's.
  let para = false, joined = false, blank = true, math = false, depth = 0, list = -1, column = 0, prev = 0, rule = false;
  let close: { end: RegExp; level: number; joined: boolean; limit?: number } | undefined;
  // A dashed line, escaped or not, is the table rule's, never
  // an item here.
  const marker = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/, dashes = /^\\?-+(?:[ \t]+-+)*[ \t]*$/, starred = /^(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
  for (const line of source.split("\n")) {
    const start = at;
    at += line.length + 1;
    const lead = /^[ \t>]*/.exec(line)![0], body = line.slice(lead.length), level = (lead.match(/>/g) ?? []).length;
    const full = (/^[ \t>]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+[ \t>]*)*/.exec(line)![0].match(/>/g) ?? []).length;
    const nth = (count: number): number => { let end = 0; while (count-- > 0) end = lead.indexOf(">", end) + 1; return end; };
    // The indentation after the count-th quote marker and its optional space.
    const space = (count: number): number => (/^[ \t]*/.exec(lead.slice(nth(count)))![0].replace(count ? /^[ \t]/ : /^$/, "").replace(/\t/g, "    ")).length;
    // The same in columns, as CommonMark measures a closing fence: a tab
    // reaches the next multiple of four from its source column.
    const columns = (count: number): number => {
      const from = nth(count), end = from + /^[ \t]*/.exec(lead.slice(from))![0].length;
      let col = 0, content = 0;
      for (let index = 0; index < end; index++) {
        if (index === from) content = col + (count ? 1 : 0);
        col = lead[index] === "\t" ? col + 4 - col % 4 : col + 1;
      }
      return end > from ? col - content : 0;
    };
    if (close && level >= close.level) {
      out.push(line);
      prev = full;
      blank = !body;
      // A closing fence sits at its opener's quote depth, indented at most
      // three columns past the container's content, as in CommonMark.
      if (close.end.test(line) && (close.limit === undefined || (level === close.level && columns(level) <= close.limit))) { joined = close.joined; close = undefined; }
      continue;
    }
    close = undefined;
    if (!body) {
      // A quote marker alone under a paragraph still opens a quote.
      if ((para || joined) && level > depth && space(depth) <= (list >= 0 ? column + 3 : 3)) out.push(lead.slice(0, nth(depth)).replace(/[^ \t>]/g, " ").trimEnd());
      // Pandoc reads a quote marker alone as a quote line, not a blank one.
      out.push(line); para = joined = rule = false; blank = true; prev = full; continue;
    }
    const indent = space(level), item = marker.test(body) && !dashes.test(body) && !starred.test(body);
    if (list >= 0 && (level < list || (blank && !space(list) && !(level === list && item)))) list = -1;
    const limit = list >= 0 ? column + 3 : 3, near = indent <= limit;
    const fence = near ? /^(?:`{3,}(?!.*`)|~{3,})/.exec(body) : null, html = near ? BLOCK_HTML.exec(body) : null;
    const starts = !math && ((level > depth && space(depth) <= limit) || (near && ((item && list < 0 && /^(?:[-+*]|0*1[.)])[ \t]+\S/.test(body))
      || fence?.[0][0] === "~" || !!html?.[1] || !!html?.[3] || starred.test(body) || /^(?:#{1,6}(?:[ \t]|$)|\[\^[^\]\s]+\]:)/.test(body))));
    // With no paragraph open, a line outside the last line's quote closes it
    // in CommonMark; Pandoc's quote takes the line in.
    const open = para, leaves = level < prev;
    // A dashed line, and the line under one that ends a block, are the
    // table rule's: it escapes the line or adds the blank one.
    if (!dashes.test(body) && !rule && (open ? starts : (joined || leaves) && fence?.[0][0] !== "`" && !(item && list >= 0)))
      out.push(lead.slice(0, nth(open || joined ? Math.min(level, depth) : level)).replace(/[^ \t>]/g, " ").trimEnd());
    out.push(line);
    blank = joined = false;
    prev = full;
    // A block that starts here opens its own paragraph, if any.
    if (starts || item) para = false;
    const dollars = !fence && !html && (line.match(/\$\$/g) ?? []).length % 2 === 1, text = math || dollars;
    if (dollars) math = !math;
    if (fence && !text) close = { end: new RegExp(`^[ \\t>]*${fence[0][0]}{${fence[0].length},}[ \\t]*$`), level, joined: false, limit };
    else if (html && !text) {
      // This versioned machine block includes an Obsidian comment around its
      // JSON fence. Its reader requires the wrapper's exact line boundaries;
      // the heading inside it is data, not a prose block to separate.
      const stored = line === "<!-- molbio:cloning-provenance:start -->"
        && /^<!-- molbio:cloning-provenance:start -->\n%%\n## Cloning provenance\n\n(`{3,})molbio-cloning\n[\s\S]*?\n\1\n%%\n<!-- molbio:cloning-provenance:end -->(?:\n|$)/.test(source.slice(start));
      const end = stored ? /^<!-- molbio:cloning-provenance:end -->$/
        : html[1] || html[2] ? /<\/(?:script|pre|style|textarea)>/i : html[3] ? /^[ \t>]*$/ : ({ "!--": /-->/, "?": /\?>/, "![CDATA[": /\]\]>/ } as Record<string, RegExp>)[html[4]] ?? />/;
      // Pandoc reads an indented raw block as a paragraph too.
      const inline = !stored && ((open && !starts) || (!html[3] && indent > (list >= 0 ? column : 0)));
      if (!stored && !html[3] && end.test(body.slice(html[0].length))) joined = inline;
      else close = { end, level, joined: inline };
    } else if (item && near) { list = level; column = indent + marker.exec(body)![0].length; }
    const heading = near && /^#{1,6}(?:[ \t]|$)/.test(body);
    // With no paragraph open, "--" is text, not a rule.
    if (!text && (fence || html || heading || (near && (starred.test(body) || (dashes.test(body) && (para || /^-(?:[ \t]|$)|^(?:-[ \t]*){3,}$/.test(body))) || /^(?:[-+*]|\d{1,9}[.)])[ \t]*$/.test(body)
      || (para && /^=+[ \t]*$/.test(body)))) || (!para && (!near || /^\[(?!\^)[^\]]+\]:/.test(body))))) {
      para = false;
      // Pandoc reads an indented heading as a paragraph, open after it.
      if (heading && !text && indent > (list >= 0 ? column : 0)) { joined = true; depth = full; }
    } else if (!para) { para = true; depth = full; }
    rule = !para && near && dashes.test(body);
  }
  return out.join("\n");
}

/** LuaLaTeX halts on a C0 control or DEL ("Text line contains an invalid
 * character"). Word writes U+000B for Shift+Enter: in the body a run of them
 * becomes a hard line break that keeps the line's indent and quote markers.
 * In front matter, a heading or a table row, where a line break would end
 * the value, heading or row, it becomes a space, as does every other control.
 * NUL stays, so the export still refuses it as text it cannot inspect. Runs
 * before the copy writers, so they read the breaks as typed text. */
export function pandocControlText(source: string): string {
  const control = /[\x01-\x08\x0B\x0E-\x1F\x7F]/;
  if (!control.test(source)) return source;
  const lead = /^(?:[ \t]*\r?\n)*---[ \t]*\r?\n/.exec(source)?.[0] ?? "";
  const close = lead ? /^(?:---|\.\.\.)[ \t]*\r?$/m.exec(source.slice(lead.length)) : null;
  const header = close ? lead.length + close.index : 0;
  const body = source.slice(header).replace(/[^\n]+/g, line => {
    if (!control.test(line)) return line;
    const prefix = /^[ \t>]*/.exec(line)![0];
    const breaks = !line.includes("|") && !/^#{1,6}(?:[ \t]|\r?$)/.test(line.slice(prefix.length));
    return line.replace(/\x0B+/g, (run: string, at: number) => !breaks || at === prefix.length ? " "
      : /^[ \t]*\r?$/.test(line.slice(at + run.length)) ? "  " : `  \n${prefix}`).replace(/[\x01-\x08\x0B\x0E-\x1F\x7F]/g, " ");
  });
  return source.slice(0, header).replace(/[\x01-\x08\x0B\x0E-\x1F\x7F]/g, " ") + body;
}

/** LaTeX's list counter holds at most 2,147,483,647, and Pandoc sets it to
 * an ordered list's start minus one. An ordinal of ten or more digits where a
 * list item may start, outside fenced code, gets an escaped delimiter, so
 * Pandoc prints it as text. */
export function pandocOrdinalText(source: string): string {
  if (!/\d{10}/.test(source)) return source;
  const fences = fencedCodeRanges(source);
  return source.replace(/^((?:[ \t]*>)*[ \t]*(?:(?:[-+*]|\(?\d{1,9}[.)]|\(?[A-Za-z][.)])[ \t]+(?:[ \t]*>)*)*\(?0*[1-9]\d{9,})([.)])/gm,
    (line: string, lead: string, delimiter: string, at: number) => fences.some(fence => at >= fence.start && at < fence.end) ? line : `${lead}\\${delimiter}`);
}

/** The copy file's own text, when it differs from the shared copy text the
 * complete document reads: rendered alone, a copy also prints code in a note
 * as lines and reads column tables as prose. */
export function sanitizePandocCopyAlone(source: string, siunitxLoaded = false, rewrite = (text: string) => text): string | undefined {
  // A quick check first: YAML escapes as line breaks, and no front matter
  // opener, which reads as a rule.
  const text = source.replace(/\r/g, "").replace(/\\n/g, "\n").replace(/^(?:[ \t]*\n)*---[ \t]*\n/, "\n");
  return aloneText(text) === text ? undefined : sanitizePandocNoteCopy(source, siunitxLoaded, true, rewrite);
}

/** Rewrite prose while preserving fenced, indented and inline code bytes. */
export function rewriteOutsideFencedBlocks(source: string, rewrite: (chunk: string, restore: (value: string) => string) => string): string {
  const fences = fencedCodeRanges(source);
  const ranges: Array<{ start: number; end: number }> = [...fences, ...indentedCodeRanges(source, fences)];
  ranges.sort((a, b) => a.start - b.start);
  let prefix = "\u0000molbio-code-";
  while (source.includes(prefix)) prefix += "-";
  const inline = (prose: string): string => {
    if (!prose) return "";
    const saved: string[] = [];
    const restore = (value: string): string => value.replace(new RegExp(`${prefix}(\\d+)\u0000`, "g"), (_, index: string) => saved[Number(index)]);
    const ticks = /`+/g;
    let masked = "", cursor = 0;
    for (let open = ticks.exec(prose); open; open = ticks.exec(prose)) {
      let escapes = 0;
      for (let i = open.index - 1; i >= 0 && prose[i] === "\\"; i--) escapes++;
      if (escapes % 2) continue;
      const close = /`+/g;
      close.lastIndex = ticks.lastIndex;
      let end: RegExpExecArray | null;
      do { end = close.exec(prose); } while (end && end[0].length !== open[0].length);
      if (!end) continue;
      const stop = end.index + end[0].length;
      masked += prose.slice(cursor, open.index) + `${prefix}${saved.length}\u0000`;
      saved.push(prose.slice(open.index, stop));
      cursor = stop;
      ticks.lastIndex = stop;
    }
    return restore(rewrite(masked + prose.slice(cursor), restore));
  };
  let output = "", cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) continue;
    output += inline(source.slice(cursor, range.start)) + source.slice(range.start, range.end);
    cursor = range.end;
  }
  return output + inline(source.slice(cursor));
}

function nativePandocHtml(source: string): string {
  return rewriteOutsideFencedBlocks(source, text => {
    text = text.replace(/^([ \t]*(?:Table:|:)[^\n]*[ \t])(\{#[^\s{}]+\})[ \t]*$/gm, "$1[]$2");
    // A "!" before sub or sup tags that are dropped below must not join the following link into an image.
    text = text.replace(/(?<!\\)((?:\\\\)*)!(?=(?:<\/?(?:sub|sup)>)+\[)/gi, "$1\\!");
    let before: string;
    do {
      before = text;
      text = text.replace(/<(sub|sup)>((?:[^<>]|<br\s*\/?>)*)<\/\1>/gi, (_, name: string, content: string) => {
        const mark = name.toLowerCase() === "sub" ? "~" : "^";
        return content.split(/(<br\s*\/?>)/gi).map(body => body && !/[\s<>]/.test(body) && !body.includes(mark) ? mark + body + mark : body).join("");
      });
    } while (text !== before);
    return text.replace(/^[ \t]*\|.*$/gm, row => row.replace(/<br\s*\/?>/gi, " "))
      .replace(/<\/?(?:sub|sup)>|<br\s*\/?>/gi, tag => /^<br/i.test(tag) ? " \\\n" : "");
  });
}

/** An empty class makes Pandoc print \documentclass{}, which halts LaTeX.
 * Before removing its pair, inline aliases to its key or value so an anchor
 * on the removed node leaves no dangling references or changed values. */
function omitEmptyDocumentClass(doc: Yaml.Document): boolean {
  if (!isMap(doc.contents)) return false;
  const removed = doc.contents.items.filter(pair => {
    if (!isScalar(pair.key) || pair.key.value !== "documentclass") return false;
    const value = isAlias(pair.value) ? pair.value.resolve(doc) : pair.value;
    return value == null || (isScalar(value) && !String(value.value ?? "").trim())
      || ((isSeq(value) || isMap(value)) && !value.items.length);
  });
  if (!removed.length) return false;
  const nodes = new Set(removed.flatMap(pair => [pair.key, pair.value]));
  visitYaml(doc, { Alias(_key, alias) {
    const target = alias.resolve(doc);
    if (target && nodes.has(target)) return doc.createNode(target.toJSON());
  } });
  doc.contents.items = doc.contents.items.filter(pair => !removed.includes(pair));
  return true;
}

/**
 * The note copy a recipient may render alone with plain `pandoc`, which
 * reads its first YAML block as metadata and then each string in it as
 * Markdown. YAML undoes the escapes the filter adds to a double-quoted
 * value, so each string the filter changes is written again as a JSON
 * string of the filtered text, in every scalar form. A block the YAML
 * reader rejects, and every later block, prints as text, as in the whole
 * package. A copy with nothing to rewrite keeps its exact bytes. With
 * `alone`, the text is the copy file's own (see sanitizePandocCopyAlone).
 */
export function sanitizePandocNoteCopy(source: string, siunitxLoaded = false, alone = false, rewrite = (text: string) => text): string {
  const text = source.replace(/\r/g, "");
  const native = (value: string): string => nativePandocHtml(rewrite(value));
  const own = (value: string, apart = true): string => alone ? aloneText(value, apart) : value;
  const filter = (value: string, rewritten = false): string => dropPandocKeyValueAttributes(sanitizePandocMath(own(pandocBlockBreaks(rewritten ? nativePandocHtml(value) : native(value))), siunitxLoaded).markdown);
  // A YAML header holds no math, so each value is text only.
  const asText = (value: string): string => dropPandocKeyValueAttributes(sanitizePandocMath(own(native(value), false), siunitxLoaded, true).markdown);
  const lead = /^(?:[ \t]*\n)*---[ \t]*\n(?=[ \t]*[^\s])/.exec(text)?.[0] ?? "";
  const close = lead ? /^(?:---|\.\.\.)[ \t]*(?:\n|$)/m.exec(text.slice(lead.length)) : null;
  let yaml = close ? text.slice(lead.length, lead.length + close.index) : "";
  let doc = close ? parseDocument(yaml, { uniqueKeys: false }) : undefined;
  if (!doc || doc.errors.length || /[\u0085\u2028\u2029]/.test(yaml)) {
    const body = laterMetadataAsText(native(text));
    if (body !== text) return filter(body, true);
    const math = sanitizePandocMath(own(pandocBlockBreaks(text)), siunitxLoaded).markdown;
    return dropPandocKeyValueAttributes(source.includes("$") || math !== text ? math : source);
  }
  if (omitEmptyDocumentClass(doc)) doc = parseDocument(yaml = doc.toString({ lineWidth: 0, verifyAliasOrder: false }), { uniqueKeys: false });
  const moved = headerIncludesInBody(yaml, doc);
  if (moved !== yaml) doc = parseDocument(yaml = moved, { uniqueKeys: false });
  const edits: { start: number; end: number; text: string }[] = [];
  // Pandoc prints `thanks` in a LaTeX \thanks note, where any block but a
  // paragraph halts LaTeX, so the copy joins it into one line and writes a
  // first character that could open a block as an entity.
  const inline = (value: string): string => {
    const line = value.split("\n").map(part => part.trim()).filter(Boolean).join(" ");
    if (!line) return value;
    const first = String.fromCodePoint(line.codePointAt(0)!);
    return /^(?:[-+*#>|:~`<\\([_%!]|(?:\d+|[A-Za-z]|[ivxlcdmIVXLCDM]+)[.)](?!\S))/.test(line) ? `&#${first.codePointAt(0)};${line.slice(first.length)}` : line;
  };
  const visit = (node: unknown, thanks = false): void => {
    // An anchored key can stand as a value elsewhere, through its alias.
    if (isMap(node)) for (const pair of node.items) { visit(pair.key); visit(pair.value, thanks || (node === doc!.contents && isScalar(pair.key) && pair.key.value === "thanks")); }
    else if (isSeq(node)) for (const item of node.items) visit(item, thanks);
    else if (isScalar(node) && node.range) {
      const value = typeof node.value === "string" ? node.value : node.source;
      const text = typeof value === "string" ? asText(thanks ? inline(value) : value) : value;
      if (typeof value !== "string" || text === value) return;
      const [from, to] = node.range;
      const quoted = JSON.stringify(text).replace(/[\u007f-\u009f\u2028\u2029\ufeff]/g,
        char => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
      edits.push({ start: from, end: to, text: quoted + (yaml[to - 1] === "\n" ? "\n" : "") });
    }
  };
  visit(doc.contents);
  for (const edit of edits.sort((a, b) => b.start - a.start)) yaml = yaml.slice(0, edit.start) + edit.text + yaml.slice(edit.end);
  const end = lead.length + close!.index + close![0].length;
  const markdown = lead + yaml + close![0] + filter(laterMetadataAsText(text.slice(end)));
  return markdown === text && !source.includes("$") ? source : markdown;
}

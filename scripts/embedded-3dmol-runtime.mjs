/**
 * Shared build-time wrapper for the pinned 3Dmol npm package.
 *
 * The production bundle and the tests import this one implementation, so a
 * test cannot pass against a looser copy of the hardening logic.
 */
import { parse } from "acorn";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function jsBlockComment(source) {
  return source.replace(/\*\//g, "* /");
}

function replaceExact(source, needle, replacement, label, expected = 1) {
  const count = source.split(needle).length - 1;
  if (count !== expected) {
    throw new Error(
      `Embedded 3Dmol hardening expected ${expected} ${label} anchor(s), found ${count}.`,
    );
  }
  return source.split(needle).join(replacement);
}

function replaceExactRegex(source, pattern, replacement, label, expected = 1) {
  const matches = [...source.matchAll(pattern)];
  if (matches.length !== expected) {
    throw new Error(
      `Embedded 3Dmol hardening expected ${expected} ${label} match(es), found ${matches.length}.`,
    );
  }
  return source.replace(pattern, replacement);
}

export const PINNED_3DMOL_PATH = resolve(import.meta.dirname, "../node_modules/3dmol/build/3Dmol-min.js");

// A lost context can make drawing-buffer dimensions unavailable even before
// the first GL call. Keep canvas sizing and framebuffer initialization intact.
const grid = "null!=this.rows&&null!=this.cols&&null!=this.row&&null!=this.col";
const rejectNetwork = 'Promise.reject(new Error("MolBio disables 3Dmol network helpers; load structure data through Obsidian requestUrl."))';
export const PINNED_3DMOL_PATCHES = [
  [
    `${grid}){var e=this._gl.drawingBufferWidth`,
    `${grid}&&!this.isLost()){var e=this._gl.drawingBufferWidth`,
    "setViewport grid condition",
  ],
  [
    "this.isLost()||(this._gl.enable(this._gl.SCISSOR_TEST)",
    "this._gl.enable(this._gl.SCISSOR_TEST)",
    "setViewport scissor guard",
  ],
  [
    "this._gl.viewport(e*this.col,t*this.row,e,t))",
    "this._gl.viewport(e*this.col,t*this.row,e,t)",
    "setViewport guard end",
  ],
  [
    "setSize(e,t){if(this.devicePixelRatio=",
    "setSize(e,t){this.devicePixelRatio=",
    "setSize pixel ratio",
  ],
  [
    `${grid}){var i=e/this.cols,r=t/this.rows;`
      + "this._viewportWidth=i*this.devicePixelRatio,this._viewportHeight=r*this.devicePixelRatio,"
      + "this._viewportWidth=this._gl.drawingBufferWidth/this.cols,this._viewportHeight=this._gl.drawingBufferHeight/this.rows,"
      + "this.setViewport()}else this._viewportWidth=this._canvas.width",
    `${grid}?(this.isLost()||(this._viewportWidth=this._gl.drawingBufferWidth/this.cols,`
      + "this._viewportHeight=this._gl.drawingBufferHeight/this.rows),this.setViewport()):(this._viewportWidth=this._canvas.width",
    "setSize grid dimensions",
  ],
  [
    "this._gl.drawingBufferHeight);this.initFrameBuffer()",
    "this._gl.drawingBufferHeight)),this.initFrameBuffer()",
    "setSize framebuffer initialization",
  ],
  [
    'callback=eval("("+callback+")")',
    `callback=function(){console.warn("String callbacks are disabled in MolBio's bundled 3Dmol runtime.")}`,
    "string callback",
  ],
  [
    "function get(e,t){var i=fetch(e).then(checkStatus).then((e=>e.text()));",
    `function get(e,t){var i=${rejectNetwork};`,
    "text request helper",
  ],
  [
    'function getbin(e,t,i,r){var s;return s="POST"==i?fetch(e,{method:"POST",body:r}).then((e=>checkStatus(e))).then((e=>e.arrayBuffer())):'
      + "fetch(e).then((e=>checkStatus(e))).then((e=>e.arrayBuffer())),t?s.then(t):s}",
    `function getbin(e,t,i,r){var s=${rejectNetwork};return t?s.then(t):s}`,
    "binary request helper",
  ],
];

export function patchPinned3DmolSource(source) {
  for (const [needle, replacement, label] of PINNED_3DMOL_PATCHES) {
    source = replaceExact(source, needle, replacement, label);
  }
  // The downstream hardening depends on the entire input, including code
  // outside the replacement anchors.
  const sha256 = createHash("sha256").update(source).digest("hex");
  if (sha256 !== "6ae0464d9872ef64a8d55f3955742be85b5a4abf1bd2d37c3419c0b442cb8950") {
    throw new Error(`Unexpected patched 3Dmol.js 2.5.2 SHA-256: ${sha256}.`);
  }
  return source;
}

export function readPinned3DmolSource() {
  return patchPinned3DmolSource(readFileSync(PINNED_3DMOL_PATH, "utf8"));
}

/**
 * Apply fail-closed security and lifecycle patches to the pinned 3Dmol v2.5.2
 * asset. Every fragile upstream anchor is counted exactly; an asset update
 * must be reviewed instead of silently dropping one of these protections.
 */
export function harden3DmolSource(source) {
  let bundledSource = source;
  bundledSource = replaceExact(
    bundledSource,
    "__webpack_module_cache__={};function __webpack_require__",
    "__webpack_module_cache__={};var $3Dmol;function __webpack_require__",
    "private SurfaceWorker declaration",
  );
  bundledSource = replaceExact(
    bundledSource,
    "__webpack_require__(16),__webpack_require__(185);var __webpack_exports__=__webpack_require__(307);",
    "$3Dmol=__webpack_require__(16),__webpack_require__(185);var __webpack_exports__=__webpack_require__(307);",
    "private SurfaceWorker runtime binding",
  );
  bundledSource = replaceExact(
    bundledSource,
    "window&&(window.$3Dmol=t)",
    "void 0",
    "runtime global publication",
  );
  bundledSource = replaceExact(
    bundledSource,
    '307:e=>{"object"==typeof e.exports&&(e.exports=window.$3Dmol)}',
    '307:e=>{"object"==typeof e.exports&&(e.exports=$3Dmol)}',
    "private runtime export",
  );

  const stringCallbackEval =
    /callback\s*=\s*eval\s*\(\s*"\("\s*\+\s*callback\s*\+\s*"\)"\s*\)/g;
  if (stringCallbackEval.test(bundledSource)) {
    stringCallbackEval.lastIndex = 0;
    bundledSource = replaceExactRegex(
      bundledSource,
      stringCallbackEval,
      'callback=function(){console.warn("String callbacks are disabled in MolBio\\\'s bundled 3Dmol runtime.")}',
      "string-callback eval",
    );
  }

  const disabledNetworkHelpers =
    'function get(e,t){var i=Promise.reject(new Error("MolBio disables 3Dmol network helpers; load structure data through Obsidian requestUrl."));return t?i.then(t):i}function getbin(e,t,i,r){var s=Promise.reject(new Error("MolBio disables 3Dmol network helpers; load structure data through Obsidian requestUrl."));return t?s.then(t):s}';
  const directFetchHelpers =
    /function get\(e,t\)\{var i=fetch\(e\)\.then\(checkStatus\)\.then\(\(e=>e\.text\(\)\)\);return t\?i\.then\(t\):i\}function getbin\(e,t,i,r\)\{var s;return s="POST"==i\?fetch\(e,\{method:"POST",body:r\}\)\.then\(\(e=>checkStatus\(e\)\)\)\.then\(\(e=>e\.arrayBuffer\(\)\)\):fetch\(e\)\.then\(\(e=>checkStatus\(e\)\)\)\.then\(\(e=>e\.arrayBuffer\(\)\)\),t\?s\.then\(t\):s\}/g;
  if (directFetchHelpers.test(bundledSource)) {
    directFetchHelpers.lastIndex = 0;
    bundledSource = replaceExactRegex(
      bundledSource,
      directFetchHelpers,
      disabledNetworkHelpers,
      "fetch helper",
    );
  } else {
    bundledSource = replaceExact(
      bundledSource,
      disabledNetworkHelpers,
      disabledNetworkHelpers,
      "pre-hardened network helper",
    );
  }

  bundledSource = replaceExactRegex(
    bundledSource,
    /\bnew\s+XMLHttpRequest\b/g,
    'new class{constructor(){throw new Error("MolBio disables 3Dmol browser request helpers; load structure data through Obsidian requestUrl.")}}',
    "XMLHttpRequest constructor",
  );

  const lifecycleMethods =
    'class GLViewer{__molbioListen(e,t,i,r){const s=i.bind(this);return e.addEventListener(t,s,r),this.__molbioListeners.push([e,t,s,r]),s}'
    + '__molbioDispose(){if(this.__molbioDisposed)return;this.__molbioDisposed=!0;'
    + 'try{this.stopAnimate()}catch(e){}'
    + 'clearInterval(this.spinInterval),this.spinInterval=null,clearTimeout(this.hoverTimeout),this.hoverTimeout=null,clearTimeout(this.longTouchTimeout),this.longTouchTimeout=null;'
    + 'for(const e of this.__molbioListeners){try{e[0].removeEventListener(e[1],e[2],e[3])}catch(e){}}this.__molbioListeners=[];'
    + 'try{this.divwatcher?.disconnect()}catch(e){}this.divwatcher=null;'
    + 'try{this.intwatcher?.disconnect()}catch(e){}this.intwatcher=null;'
    + 'const e=this.glDOM,t=this.renderer;try{this.clear()}catch(e){}'
    + 'if(e){try{delete e._3dmol_viewer}catch(t){e._3dmol_viewer=null}try{e.remove()}catch(e){}}'
    + 'try{t?.getContext?.()?.getExtension?.("WEBGL_lose_context")?.loseContext?.()}catch(e){}'
    + 'this.linkedViewers=[],this.viewChangeCallback=null,this.stateChangeCallback=null,this.callback=null,this.userContextMenuHandler=null,this.current_hover=null,this.container=null,this.glDOM=null,this.renderer=null}';

  bundledSource = replaceExact(
    bundledSource,
    "class GLViewer{",
    lifecycleMethods,
    "GLViewer class",
  );
  bundledSource = replaceExact(
    bundledSource,
    "constructor(e,t={}){if(this.nomouse=!1,",
    "constructor(e,t={}){if(this.__molbioDisposed=!1,this.__molbioListeners=[],this.__molbioResize=null,this.nomouse=!1,",
    "GLViewer constructor",
  );

  const listenerReplacements = [
    [
      'this.glDOM.addEventListener("webglcontextlost",this._handleLostContext.bind(this))',
      'this.__molbioListen(this.glDOM,"webglcontextlost",this._handleLostContext)',
      "canvas context-loss listener",
    ],
    [
      'this.glDOM.addEventListener("mousedown",this._handleMouseDown.bind(this),{passive:!1})',
      'this.__molbioListen(this.glDOM,"mousedown",this._handleMouseDown,{passive:!1})',
      "canvas mousedown listener",
    ],
    [
      'this.glDOM.addEventListener("touchstart",this._handleMouseDown.bind(this),{passive:!1})',
      'this.__molbioListen(this.glDOM,"touchstart",this._handleMouseDown,{passive:!1})',
      "canvas touchstart listener",
    ],
    [
      'this.glDOM.addEventListener("wheel",this._handleMouseScroll.bind(this),{passive:!1})',
      'this.__molbioListen(this.glDOM,"wheel",this._handleMouseScroll,{passive:!1})',
      "canvas wheel listener",
    ],
    [
      'this.glDOM.addEventListener("mousemove",this._handleMouseMove.bind(this),{passive:!1})',
      'this.__molbioListen(this.glDOM,"mousemove",this._handleMouseMove,{passive:!1})',
      "canvas mousemove listener",
    ],
    [
      'this.glDOM.addEventListener("touchmove",this._handleMouseMove.bind(this),{passive:!1})',
      'this.__molbioListen(this.glDOM,"touchmove",this._handleMouseMove,{passive:!1})',
      "canvas touchmove listener",
    ],
    [
      'this.glDOM.addEventListener("contextmenu",this._handleContextMenu.bind(this),{passive:!1})',
      'this.__molbioListen(this.glDOM,"contextmenu",this._handleContextMenu,{passive:!1})',
      "canvas contextmenu listener",
    ],
    [
      'document.body.addEventListener("mouseup",this._handleMouseUp.bind(this))',
      'this.__molbioListen(document.body,"mouseup",this._handleMouseUp)',
      "body mouseup listener",
    ],
    [
      'document.body.addEventListener("touchend",this._handleMouseUp.bind(this))',
      'this.__molbioListen(document.body,"touchend",this._handleMouseUp)',
      "body touchend listener",
    ],
    [
      'window.addEventListener("resize",this.resize.bind(this))',
      'this.__molbioResize=this.__molbioListen(window,"resize",this.resize)',
      "window resize listener",
    ],
    [
      "this.divwatcher=new window.ResizeObserver(this.resize.bind(this))",
      "this.divwatcher=new window.ResizeObserver(this.__molbioResize)",
      "ResizeObserver callback",
    ],
  ];
  for (const [needle, replacement, label] of listenerReplacements) {
    bundledSource = replaceExact(
      bundledSource,
      needle,
      replacement,
      label,
    );
  }

  const viewerStart = bundledSource.indexOf("class GLViewer{");
  const viewerEnd = bundledSource.indexOf("class ", viewerStart + 15);
  const viewerSource = bundledSource.slice(
    viewerStart,
    viewerEnd > viewerStart ? viewerEnd : bundledSource.length,
  );
  if (
    !viewerSource.includes("__molbioDispose()")
    || /addEventListener\([^;]{0,240}\.bind\(this\)/.test(viewerSource)
  ) {
    throw new Error(
      "Embedded 3Dmol GLViewer lifecycle hardening is incomplete.",
    );
  }

  if (
    /\beval\s*\(/.test(bundledSource)
    || /\bnew\s+Function\s*\(/.test(bundledSource)
    || /\bfetch\s*\(/.test(bundledSource)
    || /\bXMLHttpRequest\b/.test(bundledSource)
    || /\bwindow\.\$3Dmol\b/.test(bundledSource)
  ) {
    throw new Error(
      "Embedded 3Dmol runtime still contains dynamic execution, direct networking, or shared-global publication.",
    );
  }

  return bundledSource;
}

/**
 * Wrap already-reviewed runtime code in a private CommonJS-shaped envelope.
 * This helper is exported so tests can prove an empty private export cannot
 * fall through to another plugin's ambient global.
 */
export function wrapPrivate3DmolRuntime(bundledSource, notice) {
  return `
/*!
${jsBlockComment(notice)}
*/
let runtime = null;
export default function load3DmolRuntime() {
  if (runtime) return runtime;

  const module = { exports: {} };
  const exports = module.exports;
  const define = undefined;

  (function () {
${bundledSource}
  }).call(globalThis);

  const candidate = module.exports?.default ?? module.exports?.$3Dmol ?? module.exports?.["3Dmol"] ?? module.exports;
  if (!candidate?.createViewer) {
    throw new Error("Embedded 3Dmol runtime did not privately export createViewer.");
  }
  runtime = candidate;
  return runtime;
}
`;
}

const SHADER_LITERAL_COUNT = 31;
const SHADER_KEYWORDS = /\b(?:uniform|varying|attribute|gl_FragColor|gl_Position)\b/;
// Line comments that 3Dmol's Renderer.getShader rewrites as text under WebGL2
// (`//DEFINEFRAGCOLOR` becomes `out vec4 glFragColor;`). Dropping one leaves
// the fragment shader writing an undeclared output. A marker inside a block
// comment is rewritten too, but into more comment text, so it does not count.
const SHADER_REWRITE_MARKERS = ["//DEFINEFRAGCOLOR"];

/**
 * Drop GLSL comments and the whitespace next to each line break. Every newline
 * that separated two tokens stays, so preprocessor lines keep their own line;
 * whitespace at either end of the literal stays too, because 3Dmol joins some
 * shader chunks with `+` and `[...].join("\n")`. A line comment that starts
 * with a rewrite marker stays byte for byte. Unterminated comments and line
 * continuations are refused rather than guessed at.
 */
export function compactGlsl(text) {
  let out = "";
  for (let index = 0; index < text.length;) {
    if (text.startsWith("//", index)) {
      const end = text.indexOf("\n", index);
      if (end < 0) throw new Error("Embedded 3Dmol shader ends inside a line comment.");
      if (SHADER_REWRITE_MARKERS.some((marker) => text.startsWith(marker, index))) out += text.slice(index, end);
      index = end;
    } else if (text.startsWith("/*", index)) {
      const end = text.indexOf("*/", index + 2);
      if (end < 0) throw new Error("Embedded 3Dmol shader has an unterminated block comment.");
      out += " ";
      index = end + 2;
    } else {
      out += text[index];
      index += 1;
    }
  }
  if (/\\[ \t]*\n/.test(out)) throw new Error("Embedded 3Dmol shader uses a line continuation.");
  return out.replace(/[ \t]*\n\s*/g, "\n");
}

function rewriteMarkerCounts(text) {
  const counts = SHADER_REWRITE_MARKERS.map(() => 0);
  for (let index = 0; index < text.length;) {
    if (text.startsWith("/*", index)) {
      const end = text.indexOf("*/", index + 2);
      index = end < 0 ? text.length : end + 2;
    } else if (text.startsWith("//", index)) {
      SHADER_REWRITE_MARKERS.forEach((marker, which) => {
        if (text.startsWith(marker, index)) counts[which] += 1;
      });
      const end = text.indexOf("\n", index);
      index = end < 0 ? text.length : end;
    } else {
      index += 1;
    }
  }
  return counts.join(",");
}

export function glslTokens(text) {
  const code = text.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, "");
  return {
    tokens: code.split(/\s+/).filter(Boolean).join(" "),
    directives: code.split("\n").map((line) => line.trim()).filter((line) => line.startsWith("#")).join("\n"),
    // The markers are comments, which the two views above drop.
    markers: rewriteMarkerCounts(text),
  };
}

/**
 * Compact the GLSL shader sources that 3Dmol ships as string literals. The
 * GPU compiles the same tokens and preprocessor lines, so rendering does not
 * change; main.js carries about 13 KB less shader whitespace and commentary.
 */
export function compact3DmolShaderSources(source) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "script" });
  const shaders = [];
  const visit = (node) => {
    if (node.type === "Literal" && typeof node.value === "string") {
      if (node.value.includes("\n") && SHADER_KEYWORDS.test(node.value)) shaders.push(node);
      return;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) if (item && typeof item.type === "string") visit(item);
      } else if (value && typeof value.type === "string") {
        visit(value);
      }
    }
  };
  visit(ast);
  if (shaders.length !== SHADER_LITERAL_COUNT) {
    throw new Error(
      `Embedded 3Dmol shader compaction expected ${SHADER_LITERAL_COUNT} shader literals, found ${shaders.length}.`,
    );
  }
  const parts = [];
  let tail = 0;
  for (const node of shaders.sort((left, right) => left.start - right.start)) {
    const compacted = compactGlsl(node.value);
    const before = glslTokens(node.value);
    const after = glslTokens(compacted);
    if (before.tokens !== after.tokens || before.directives !== after.directives || before.markers !== after.markers) {
      throw new Error("Embedded 3Dmol shader compaction changed a GLSL token, directive or rewrite marker.");
    }
    parts.push(source.slice(tail, node.start), JSON.stringify(compacted));
    tail = node.end;
  }
  parts.push(source.slice(tail));
  return parts.join("");
}

// Webpack module 111 is UPNG; the other ids are the CommonJS copy of pako that
// only UPNG requires. Only GLViewer.apngURI reads UPNG, and MolBio never calls
// it (createProteinViewer in src/view/viewer-3dmol.ts is the only caller).
export const APNG_MODULE_IDS = [3, 71, 107, 111, 165, 358, 407, 663, 670, 681, 697, 701, 746, 788, 834, 972, 981];
export const APNG_DISABLED_ERROR = "MolBio's bundled 3Dmol runtime does not include animated PNG export.";

function webpackModuleTable(source, onToken) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "script", onToken });
  let table = null;
  const visit = (node) => {
    if (table) return;
    if (node.type === "VariableDeclarator" && node.id.name === "__webpack_modules__") {
      table = node.init;
      return;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) if (item && typeof item.type === "string") visit(item);
      } else if (value && typeof value.type === "string") {
        visit(value);
      }
    }
  };
  visit(ast);
  if (table?.type !== "ObjectExpression") {
    throw new Error("Embedded 3Dmol APNG removal could not find the webpack module table.");
  }
  // A module's requires are the calls of its third parameter with a number.
  // A shadowed name can only add requires, which keeps more modules, not fewer.
  return table.properties.map((property) => {
    const require = property.value.params?.[2]?.name;
    const text = source.slice(property.start, property.end);
    const requires = new Set();
    if (require) {
      const call = new RegExp(`(?<![\\w$.])${require.replace(/\$/g, "\\$")}\\((\\d+)\\)`, "g");
      for (const match of text.matchAll(call)) requires.add(Number(match[1]));
    }
    return { id: Number(property.key.value ?? property.key.name), text, requires, table, node: property.value, start: property.start };
  });
}

/**
 * Drop 3Dmol's animated PNG export and the UPNG and pako copies only it
 * reaches. apngURI rejects with a clear error instead. The modules dropped are
 * the ones nothing left requires, and they must be exactly the UPNG set, so an
 * asset update is reviewed instead of silently losing a module still in use.
 */
export function drop3DmolApngExport(source) {
  let bundledSource = replaceExact(
    source,
    "var r,s,n=i(111),a=i(378),",
    "var r,s,a=i(378),",
    "UPNG import",
  );
  bundledSource = replaceExactRegex(
    bundledSource,
    /apngURI\(e\)\{let t=this;.*?\(0,n\.encode\)\(r,s,a,0,o\).*?\}getCanvas\(\)\{/g,
    `apngURI(e){return Promise.reject(new Error(${JSON.stringify(APNG_DISABLED_ERROR)}))}getCanvas(){`,
    "apngURI method",
  );

  const modules = webpackModuleTable(bundledSource);
  const byId = new Map(modules.map((module) => [module.id, module]));
  const reached = new Set();
  const pending = [...bundledSource.matchAll(/__webpack_require__\((\d+)\)/g)].map((match) => Number(match[1]));
  while (pending.length > 0) {
    const id = pending.pop();
    if (reached.has(id) || !byId.has(id)) continue;
    reached.add(id);
    pending.push(...byId.get(id).requires);
  }
  const dropped = modules.filter((module) => !reached.has(module.id)).map((module) => module.id);
  const expected = [...APNG_MODULE_IDS].sort((left, right) => left - right);
  if (dropped.sort((left, right) => left - right).join(",") !== expected.join(",")) {
    throw new Error(
      `Embedded 3Dmol APNG removal expected to drop modules ${expected.join(",")}, found ${dropped.join(",")}.`,
    );
  }
  const { table } = modules[0];
  const kept = modules.filter((module) => reached.has(module.id)).map((module) => module.text);
  return `${bundledSource.slice(0, table.start)}{${kept.join(",")}}${bundledSource.slice(table.end)}`;
}

// Webpack module 75 is pako. Its only readers are utilities.inflateString
// (module 864) and VolumeData (module 848), and both call only its inflate,
// for gzip-compressed input: a ".gz" format, MMTF or a volume file. MolBio
// passes uncompressed "pdb" text and adds no volumes.
export const GZIP_MODULE_ID = 75;
export const GZIP_DISABLED_ERROR = "MolBio's bundled 3Dmol runtime does not read gzip-compressed data.";
const GZIP_MODULE_HEAD = "75:(e,t,i)=>{function r(e){let t=e.length;for(;--t>=0;)e[t]=0}i.r(t),i.d(t,{Deflate:()=>yi,Inflate:()=>Ai,constants:()=>Mi,default:()=>Ti,deflate:()=>bi,deflateRaw:()=>xi,gzip:()=>wi,inflate:()=>Ci,inflateRaw:()=>Si,ungzip:()=>zi});";
const GZIP_READS = [
  [848, "(0,o.inflate)", 2],
  [864, "pako__WEBPACK_IMPORTED_MODULE_3__", 2],
  [864, "(0,pako__WEBPACK_IMPORTED_MODULE_3__.inflate)", 1],
];

/**
 * Replace pako with an inflate that throws, so the 46 KB inflater and
 * deflater leave main.js. The readers and their reads are counted exactly, so
 * an asset update that reads more of pako is reviewed instead of broken.
 */
export function drop3DmolGzipReader(source) {
  const modules = webpackModuleTable(source);
  const pako = modules.find((module) => module.id === GZIP_MODULE_ID);
  if (!pako?.text.startsWith(GZIP_MODULE_HEAD)) {
    throw new Error("Embedded 3Dmol gzip removal expected the pinned pako module.");
  }
  const readers = modules.filter((module) => module.requires.has(GZIP_MODULE_ID)).map((module) => module.id);
  if (readers.join(",") !== "848,864") {
    throw new Error(`Embedded 3Dmol gzip removal expected pako readers 848,864, found ${readers.join(",")}.`);
  }
  for (const [id, needle, expected] of GZIP_READS) {
    const count = modules.find((module) => module.id === id).text.split(needle).length - 1;
    if (count !== expected) {
      throw new Error(`Embedded 3Dmol gzip removal expected ${expected} ${needle} in module ${id}, found ${count}.`);
    }
  }
  const stub = `${GZIP_MODULE_ID}:(e,t,i)=>{i.r(t),i.d(t,{inflate:()=>()=>{throw new Error(${JSON.stringify(GZIP_DISABLED_ERROR)})}})}`;
  const { table } = modules[0];
  const texts = modules.map((module) => (module === pako ? stub : module.text));
  return `${source.slice(0, table.start)}{${texts.join(",")}}${source.slice(table.end)}`;
}

export const PDB_ONLY_READER_ERROR = "MolBio's bundled 3Dmol runtime reads PDB structure data only.";
export const NETCDF_DISABLED_ERROR = "MolBio's bundled 3Dmol runtime does not read NetCDF trajectories.";
const PARSER_REGISTRY = "const pe={vasp:E.VASP,VASP:E.VASP,cube:L.CUBE,CUBE:L.CUBE,xyz:I,XYZ:I,sdf:O,SDF:O,json:D,cdjson:D,CDJSON:D,mcif:N,cif:N,CIF:N,mol2:V,MOL2:V,pdb:Y,PDB:Y,pdbqt:Y,PDBQT:Y,pqr:Z,PQR:Z,mmtf:J,MMTF:J,prmtop:ee,PRMTOP:ee,gro:te,GRO:te,lammpstrj:re,LAMMPSTRJ:re,bcif:fe,BCIF:fe};";
const NETCDF_READ = 'var n=new NetCDFReader(e);i=[].concat.apply([],n.getDataVariable("coordinates"))';

/**
 * MolBio's sole model-loading call is addModelsAsFrames(pdbText, "pdb").
 * Leave that parser and all viewer/rendering code intact. Non-PDB registry
 * entries and the separate NetCDF trajectory branch become explicit refusals,
 * letting Terser remove their otherwise-hidden reader implementations.
 *
 * Module 471 is the MessagePack/MMTF decoder. Only the removed MMTF and BCIF
 * parsers read its two bindings. Pin both complete modules, in addition to
 * counting edits, so an upstream change cannot introduce an unreviewed reader.
 * The accompanying scope/reachability tests check these assumptions and the
 * plugin call sites; every other webpack module stays byte-for-byte identical.
 */
export function drop3DmolUnusedReaders(source) {
  const modules = webpackModuleTable(source);
  for (const [id, expected] of [
    [16, "1b7a887ac9f1fc0723f6357f10330b62346ed9a2ebb02792bbdfc39175281113"],
    [471, "7e4333168cf5ef6d9cad00ca518fe53695630b38ab3699be2e1375fe64b50832"],
  ]) {
    const module = modules.find((entry) => entry.id === id);
    if (!module || createHash("sha256").update(module.text).digest("hex") !== expected) {
      throw new Error(`Embedded 3Dmol reader removal requires review of changed module ${id}.`);
    }
  }
  const readers = modules.filter((module) => module.requires.has(471)).map((module) => module.id);
  if (readers.join(",") !== "16") {
    throw new Error(`Embedded 3Dmol reader removal expected MessagePack reader 16, found ${readers.join(",")}.`);
  }
  let viewer = modules.find((module) => module.id === 16).text;
  const registry = PARSER_REGISTRY.replace(/:([\w.]+)/g, (match, value) => value === "Y" ? match : ":__molbioUnusedReader");
  viewer = replaceExact(viewer, PARSER_REGISTRY,
    `function __molbioUnusedReader(){throw new Error(${JSON.stringify(PDB_ONLY_READER_ERROR)})}${registry}`,
    "non-PDB parser registry");
  viewer = replaceExact(viewer, NETCDF_READ,
    `throw new Error(${JSON.stringify(NETCDF_DISABLED_ERROR)})`, "NetCDF trajectory reader");
  viewer = replaceExact(viewer, "i(471)", "void 0", "unused MessagePack import", 2);
  const { table } = modules[0];
  const kept = modules.filter((module) => module.id !== 471)
    .map((module) => module.id === 16 ? viewer : module.text);
  return `${source.slice(0, table.start)}{${kept.join(",")}}${source.slice(table.end)}`;
}

// MolBio's viewer (src/view/viewer-3dmol.ts) calls createViewer,
// addModelsAsFrames, setStyle, zoomTo, render, clear and __molbioDispose. The
// GLViewer methods below add shapes, labels, surfaces, volumes, unit cells,
// animation, exports or camera presets that no MolBio code reaches; each
// becomes a method that throws its own name. Methods a kept path calls stay:
// clear calls removeAllSurfaces, removeAllModels, removeAllLabels and
// removeAllShapes; __molbioDispose calls stopAnimate; render calls getView and
// setView; the constructor calls setViewStyle; removeModel calls getModel.
export const VIEWER_SURFACE_METHODS = [
  "addArrow", "addAsOneMolecule", "addBox", "addCurve", "addCustom", "addCylinder", "addIsosurface", "addLabel",
  "addLine", "addLineDashed", "addMesh", "addModels", "addPropertyLabels", "addResLabels", "addShape", "addSphere",
  "addSurface", "addUnitCell", "addVolumetricData", "addVolumetricRender", "animate", "carveUpExtent", "center",
  "createModelFrom", "enableContextMenu", "enableFog", "exportJSON", "exportVRML", "fitSlab", "generateMeshSyncHelper",
  "generateSurfaceMesh", "getAtomsWithin", "getFrame", "getMatWithStyle", "getNumFrames", "getSelectionCenter",
  "getSlab", "getUniqueValues", "hasVolumetricRender", "hideAllLabels", "jmolMoveTo", "linkViewer", "mapAtomProperties",
  "pdbData", "pngURI", "removeLabel", "removeShape", "removeSurface", "removeUnitCell", "replicateUnitCell", "rotate",
  "setAutoEyeSeparation", "setBackgroundColor", "setCameraParameters", "setClickable", "setColorByElement",
  "setColorByProperty", "setDefaultCartoonQuality", "setFrame", "setHoverDuration", "setHoverable", "setLabelStyle",
  "setLabelText", "setPerceivedDistance", "setProjection", "setSlab", "setSurfaceMaterialStyle", "setZoomLimits",
  "showAllLabels", "spin", "translate", "translateScene", "vibrate", "zoom",
];
export function viewerSurfaceDisabledError(name) {
  return `MolBio's bundled 3Dmol runtime has no ${name}.`;
}
// Module 16's namespace is what load3Dmol() hands to the viewer; nothing else
// reads it once module 185 (the surface worker source) is gone. Parsers,
// GLModel and inflateString stay for the reader and gzip checks. Module 864
// (utilities) is read only by module 16, as `d.<name>`.
export const VIEWER_EXPORTS = ["CC", "GLModel", "GLViewer", "Gradient", "Parsers", "createViewer", "elementColors", "inflateString", "specStringToObject"];
export const UTILITY_EXPORTS = [
  "adjustVolumeStyle", "base64ToArray", "deepCopy", "extend", "get", "getAtomProperty", "getColorFromStyle", "getElement",
  "getExtent", "getPropertyRange", "getbin", "inflateString", "isEmptyObject", "isNumeric", "makeFunction",
  "specStringToObject",
];
// 185 builds the surface-worker blob URL from ProteinSurface at load; 848 is
// VolumeData, 865 and 797 the CUBE and VASP volume readers only it and the
// already-refused parser registry reach.
export const VIEWER_SURFACE_MODULE_IDS = [185, 797, 848, 865];

function rewriteExportTable(text, pattern, keep, label) {
  const match = text.match(pattern);
  if (!match) throw new Error(`Embedded 3Dmol viewer-surface removal could not find the ${label} export table.`);
  const entries = match[1].split(",").map((entry) => [entry.slice(0, entry.indexOf(":")), entry]);
  const names = new Set(entries.map(([name]) => name));
  for (const name of keep) {
    if (!names.has(name)) throw new Error(`Embedded 3Dmol viewer-surface removal expected ${label} to export ${name}.`);
  }
  const kept = entries.filter(([name]) => keep.includes(name)).map(([, entry]) => entry);
  const rewritten = match[0].replace(match[1], () => kept.join(","));
  return { text: text.replace(match[0], () => rewritten), dropped: [...names].filter((name) => !keep.includes(name)) };
}

/**
 * Stub the GLViewer methods MolBio never calls, keep only the exports that
 * are read, and drop the surface worker, its mesh classes and the volume
 * modules. Modules 16 and 864 are pinned by hash, every anchor is counted,
 * and the result is checked for references to removed classes and modules.
 */
export function drop3DmolUnusedViewerSurface(source) {
  const modules = webpackModuleTable(source);
  for (const [id, expected] of [
    [16, "eed2e8813c5c2d11707b358a89a52e049bcffe133eda53207ca610ba353abf1f"],
    [864, "d2a11f5e91e37b86ab2579313486c4bd20103a98beb9aa97e880633634d5f9b9"],
  ]) {
    const module = modules.find((entry) => entry.id === id);
    if (!module || createHash("sha256").update(module.text).digest("hex") !== expected) {
      throw new Error(`Embedded 3Dmol viewer-surface removal requires review of changed module ${id}.`);
    }
  }
  for (const id of VIEWER_SURFACE_MODULE_IDS) {
    if (!modules.some((module) => module.id === id)) {
      throw new Error(`Embedded 3Dmol viewer-surface removal expected module ${id}.`);
    }
  }

  const viewerModule = modules.find((module) => module.id === 16);
  const viewerClass = viewerModule.node.body.body.find((node) => node.type === "ClassDeclaration" && node.id.name === "GLViewer");
  if (!viewerClass) throw new Error("Embedded 3Dmol viewer-surface removal could not find GLViewer.");
  const stubs = new Map();
  for (const member of viewerClass.body.body) {
    const name = member.key?.name;
    if (member.type !== "MethodDefinition" || member.computed || !VIEWER_SURFACE_METHODS.includes(name)) continue;
    if (member.kind !== "method" || stubs.has(name)) {
      throw new Error(`Embedded 3Dmol viewer-surface removal expected one plain GLViewer method ${name}.`);
    }
    stubs.set(name, member);
  }
  for (const name of VIEWER_SURFACE_METHODS) {
    if (!stubs.has(name)) throw new Error(`Embedded 3Dmol viewer-surface removal expected GLViewer.${name}.`);
  }
  // GLShape's static drawCustom is assigned after the class; Terser keeps an
  // assignment to a property of an unused class, so it goes with the methods.
  const shapeStatics = viewerModule.node.body.body.filter((node) => node.type === "ExpressionStatement"
    && source.startsWith("GLShape.ISDONE=2,GLShape.drawCustom=function(e,t,i){", node.start));
  if (shapeStatics.length !== 1) {
    throw new Error(`Embedded 3Dmol viewer-surface removal expected 1 GLShape static assignment, found ${shapeStatics.length}.`);
  }
  const edits = [...stubs.values()].map((member) => [member.start, member.end,
    `${member.static ? "static " : ""}${member.key.name}(){throw new Error(${JSON.stringify(viewerSurfaceDisabledError(member.key.name))})}`]);
  edits.push([shapeStatics[0].start, shapeStatics[0].end, ""]);
  // The surface worker and GLViewer's mesh generators were the only entry
  // points. Only drop classes with no code that runs at declaration time.
  const meshClasses = ["MarchingCubeInitializer", "PointGrid", "ProteinSurface"];
  for (const name of meshClasses) {
    const matches = viewerModule.node.body.body.filter((node) => node.type === "ClassDeclaration" && node.id.name === name);
    if (matches.length !== 1 || matches[0].superClass || matches[0].body.body.some((member) =>
      member.type !== "MethodDefinition" || member.static || member.computed)) {
      throw new Error(`Embedded 3Dmol viewer-surface removal expected one plain mesh class ${name}.`);
    }
    edits.push([matches[0].start, matches[0].end, ""]);
  }
  let viewer = viewerModule.text;
  for (const [start, end, replacement] of edits.sort((left, right) => right[0] - left[0])) {
    viewer = viewer.slice(0, start - viewerModule.start) + replacement + viewer.slice(end - viewerModule.start);
  }
  viewer = replaceExact(viewer, "var E=i(797),L=i(865),F=i(392);", "var E=void 0,L=void 0,F=i(392);", "volume reader imports");
  viewer = replaceExact(viewer, "let MarchingCube=new MarchingCubeInitializer;", "let MarchingCube=void 0;", "shared marching-cube table");
  viewer = replaceExact(viewer, "ProteinSurface.MarchingCube=new MarchingCubeInitializer;var Be=i(848);",
    "var Be=void 0;", "ProteinSurface marching-cube table and VolumeData import");
  const viewerTable = rewriteExportTable(viewer, /^16:\(e,t,i\)=>\{i\.r\(t\),i\.d\(t,\{([^{}]*)\}\);/, VIEWER_EXPORTS, "viewer");
  viewer = viewerTable.text;
  const globalReads = new Set([...viewer.matchAll(/\$3Dmol\.([\w$]+)/g)].map((match) => match[1]));
  for (const name of globalReads) {
    if (viewerTable.dropped.includes(name)) {
      throw new Error(`Embedded 3Dmol viewer-surface removal dropped export ${name}, which the runtime still reads.`);
    }
  }
  if (globalReads.has("SurfaceWorker")) {
    throw new Error("Embedded 3Dmol viewer-surface removal left a surface-worker read in GLViewer.");
  }

  let utilities = modules.find((module) => module.id === 864).text;
  utilities = replaceExact(utilities, "_VolumeData__WEBPACK_IMPORTED_MODULE_1__=__webpack_require__(848),",
    "_VolumeData__WEBPACK_IMPORTED_MODULE_1__=void 0,", "utilities VolumeData import");
  const utilityReads = new Set([...viewer.matchAll(/(?<![\w$.])d\.([A-Za-z_$][\w$]*)/g)].map((match) => match[1]));
  const utilityTable = rewriteExportTable(utilities, /__webpack_require__\.d\(__webpack_exports__,\{([^{}]*)\}\);/,
    UTILITY_EXPORTS, "utilities");
  const utilityNames = [...utilityTable.dropped, ...UTILITY_EXPORTS].filter((name) => utilityReads.has(name)).sort();
  if (utilityNames.join(",") !== [...UTILITY_EXPORTS].sort().join(",")) {
    throw new Error(`Embedded 3Dmol viewer-surface removal expected the viewer to read utilities ${
      [...UTILITY_EXPORTS].sort().join(",")}, found ${utilityNames.join(",")}.`);
  }
  utilities = utilityTable.text;

  const { table } = modules[0];
  const kept = modules.filter((module) => !VIEWER_SURFACE_MODULE_IDS.includes(module.id))
    .map((module) => module.id === 16 ? viewer : module.id === 864 ? utilities : module.text);
  let bundledSource = `${source.slice(0, table.start)}{${kept.join(",")}}${source.slice(table.end)}`;
  bundledSource = replaceExact(bundledSource, "$3Dmol=__webpack_require__(16),__webpack_require__(185);",
    "$3Dmol=__webpack_require__(16);", "surface-worker module load");
  // Check every surviving module and the loader, including escaped identifiers
  // and quoted property names, after the export and worker edits are complete.
  const remaining = webpackModuleTable(bundledSource, ({ value }) => {
    if (meshClasses.includes(value)) {
      throw new Error(`Embedded 3Dmol viewer-surface removal left a reference to ${value}.`);
    }
  });
  const ids = new Set(remaining.map((module) => module.id));
  for (const module of remaining) {
    for (const id of module.requires) {
      if (!ids.has(id)) throw new Error(`Embedded 3Dmol viewer-surface removal left module ${module.id} requiring dropped module ${id}.`);
    }
  }
  return bundledSource;
}

// The Structure modal draws one style: setStyle({}, { cartoon }) replaces
// every atom's default line style before the first render. createMolObj still
// calls each per-atom drawer for every atom, and each drawer's whole body is
// `if (atom.style.<style>) { ... }`, so those seven keep the guard and throw
// their own name only if that style ever appears (MODEL_GUARDED_DRAWERS).
// Nothing calls the other members listed (the GLViewer methods that reach
// them already throw); each becomes a method that throws its own name. Kept:
// createMolObj (cartoon), setStyle, addMolData, setFrame, selectedAtoms,
// globj, removegl and the rest of the model.
export const MODEL_GUARDED_DRAWERS = {
  drawAtomClickSphere: "clicksphere", drawAtomCross: "cross", drawAtomImposter: "sphere", drawAtomInstanced: "sphere",
  drawAtomSphere: "sphere", drawBondLines: "line", drawBondSticks: "stick",
};
export const MODEL_DRAWING_METHODS = [
  "addPropertyLabels", "addResLabels", "adjustCoordinatesToBox", "calculateDashes", "drawAtomClickSphere", "drawAtomCross",
  "drawAtomImposter", "drawAtomInstanced", "drawAtomSphere", "drawBondLines", "drawBondSticks", "drawSphereImposter",
  "drawStickImposter", "enableContextMenu", "exportVRML", "getGoodCross", "getSideBondV", "parseCrd", "setClickable",
  "setColorByElement", "setColorByFunction", "setColorByProperty", "setCoordinates", "setCoordinatesFromURL",
  "setCrystData", "setCrystMatrix", "setHoverable", "toCDObject", "vibrate",
];

/**
 * Stub the GLModel members a cartoon-only viewer never calls, so Terser can
 * drop their bodies. Every listed name must be one plain GLModel method of
 * module 16; nothing else in the runtime changes.
 */
export function drop3DmolUnusedModelDrawing(source) {
  const modules = webpackModuleTable(source);
  const viewerModule = modules.find((module) => module.id === 16);
  const modelClass = viewerModule?.node.body.body.find((node) => node.type === "ClassDeclaration" && node.id.name === "GLModel");
  if (!modelClass) throw new Error("Embedded 3Dmol model-drawing removal could not find GLModel.");
  const stubs = new Map();
  for (const member of modelClass.body.body) {
    const name = member.key?.name;
    if (member.type !== "MethodDefinition" || member.computed || !MODEL_DRAWING_METHODS.includes(name)) continue;
    if (member.kind !== "method" || stubs.has(name)) {
      throw new Error(`Embedded 3Dmol model-drawing removal expected one plain GLModel method ${name}.`);
    }
    stubs.set(name, member);
  }
  for (const name of MODEL_DRAWING_METHODS) {
    if (!stubs.has(name)) throw new Error(`Embedded 3Dmol model-drawing removal expected GLModel.${name}.`);
  }
  let viewer = viewerModule.text;
  for (const member of [...stubs.values()].sort((left, right) => right.start - left.start)) {
    const name = member.key.name;
    const thrown = `throw new Error(${JSON.stringify(viewerSurfaceDisabledError(`GLModel.${name}`))})`;
    let replacement = `${member.static ? "static " : ""}${name}(){${thrown}}`;
    const style = MODEL_GUARDED_DRAWERS[name];
    if (style) {
      // Only declarations without initializers may precede the guard, and
      // nothing may follow it, so the stub is a no-op for every other atom.
      const atom = member.value.params[0];
      const body = member.value.body.body;
      const guard = body.at(-1);
      const test = guard?.type === "IfStatement" && !guard.alternate ? guard.test : undefined;
      if (atom?.type !== "Identifier" || member.static
        || body.slice(0, -1).some((node) => node.type !== "VariableDeclaration" || node.declarations.some((entry) => entry.init))
        || source.slice(test?.start, test?.end) !== `${atom.name}.style.${style}`) {
        throw new Error(`Embedded 3Dmol model-drawing removal expected GLModel.${name} to be one if (atom.style.${style}) block.`);
      }
      replacement = `${name}(${atom.name}){if(${atom.name}.style.${style})${thrown}}`;
    }
    viewer = viewer.slice(0, member.start - viewerModule.start) + replacement + viewer.slice(member.end - viewerModule.start);
  }
  const { table } = modules[0];
  const kept = modules.map((module) => module.id === 16 ? viewer : module.text);
  return `${source.slice(0, table.start)}{${kept.join(",")}}${source.slice(table.end)}`;
}

// Each listed member occurs only at its definition in the minified runtime.
// Reject missing definitions and additional occurrences before removing them.
// Keep GLViewer.apngURI as an explicit rejection stub (drop3DmolApngExport).
export const UNNAMED_MEMBERS = [
  "GLModel.addAtomSpecs", "GLModel.addFrame", "GLModel.adjustCoord", "GLModel.getCrystData", "GLModel.getRadiusFromStyle",
  "GLModel.getViewer", "GLModel.removeAtoms", "GLModel.sameObj", "GLModel.setDontDuplicateAtoms", "GLModel.setModelData",
  "GLModel.setupDFS", "GLViewer.addStyle", "GLViewer.getConfig", "GLViewer.getPerceivedDistance",
  "GLViewer.getRenderer", "GLViewer.getSurface", "GLViewer.modelToScreen", "GLViewer.nextSurfID",
  "GLViewer.screenToModelDistance", "GLViewer.setContainer", "GLViewer.setHeight", "GLViewer.setStateChangeCallback",
  "GLViewer.setViewChangeCallback", "GLViewer.setWidth", "GLViewer.shallowCopy", "GLViewer.volume",
  "GeometryGroup.getNumVertices", "GeometryGroup.getVertices", "Matrix3.getDeterminant", "Matrix4.compose",
  "Matrix4.isEqual", "Matrix4.matrix3FromTopLeft", "Quaternion.setFromEuler", "Ray.closestPointToPoint",
  "Ray.intersectPlane", "Ray.isIntersectionCylinder", "Ray.isIntersectionPlane", "Ray.recast", "Renderer.supportsVolumetric",
  "Vector3.multiplyVectors",
];

/** Delete the {@link UNNAMED_MEMBERS} class members. */
export function drop3DmolUnnamedMembers(source) {
  const ast = parse(source, { ecmaVersion: "latest", sourceType: "script" });
  const spellings = new Map();
  for (const match of source.matchAll(/[A-Za-z_$][\w$]*/g)) spellings.set(match[0], (spellings.get(match[0]) ?? 0) + 1);
  const found = new Map();
  const visit = (node) => {
    if ((node.type === "ClassDeclaration" || node.type === "ClassExpression") && node.id) {
      for (const member of node.body.body) {
        const key = `${node.id.name}.${member.key?.name}`;
        if (member.type !== "MethodDefinition" || member.computed || !UNNAMED_MEMBERS.includes(key)) continue;
        if (found.has(key)) throw new Error(`Embedded 3Dmol member removal found two ${key}.`);
        found.set(key, member);
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) { for (const item of value) if (item && typeof item.type === "string") visit(item); }
      else if (value && typeof value.type === "string") visit(value);
    }
  };
  visit(ast);
  for (const key of UNNAMED_MEMBERS) {
    if (!found.has(key)) throw new Error(`Embedded 3Dmol member removal expected ${key}.`);
    const name = key.slice(key.indexOf(".") + 1);
    if (spellings.get(name) !== 1) throw new Error(`Embedded 3Dmol member removal found ${name} spelled outside its definition.`);
  }
  let result = source;
  for (const member of [...found.values()].sort((left, right) => right.start - left.start)) {
    result = result.slice(0, member.start) + result.slice(member.end);
  }
  parse(result, { ecmaVersion: "latest", sourceType: "script" });
  return result;
}

export function make3DmolRuntimeModule(source, notice) {
  return wrapPrivate3DmolRuntime(
    compact3DmolShaderSources(drop3DmolUnnamedMembers(drop3DmolUnusedModelDrawing(drop3DmolUnusedViewerSurface(drop3DmolUnusedReaders(
      drop3DmolGzipReader(drop3DmolApngExport(harden3DmolSource(source)))))))),
    notice,
  );
}

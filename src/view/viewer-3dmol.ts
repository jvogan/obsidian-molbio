/**
 * viewer-3dmol.ts — Lazy on-demand loader for embedded 3Dmol.js.
 *
 * Obsidian installs main.js, manifest.json and styles.css. Embedding the
 * hardened runtime as an esbuild virtual module keeps it available offline
 * and defers initialization until a structure view opens.
 *
 * Runtime constraints
 *   - No bare runtime code-execution call. The hardened source is parsed as
 *     ordinary bundled JavaScript.
 *   - No dynamic-function-constructor. The wrapped source becomes an
 *     ES module that is initialized through a deferred `import()`.
 *   - No direct `fetch(...)` or `XMLHttpRequest`; 3Dmol's network helpers are
 *     neutralized at build time so structure data stays on the reviewed
 *     Obsidian request path.
 *   - No `<script>` injection.
 *
 * The build embeds the hardened source through
 * `esbuild.config.mjs::make3DmolRuntimeModule`.
 */

import type { App } from "obsidian";
import type { EmbeddedRuntime, ViewerRuntime } from "molbio:asset/3dmol-runtime";

let loadPromise: Promise<ViewerRuntime> | null = null;

function normalize3DmolRuntime(runtime: EmbeddedRuntime): ViewerRuntime {
  const candidate = [
    runtime?.default,
    runtime?.$3Dmol,
    runtime?.["3Dmol"],
    runtime,
  ].find((value) => value?.createViewer);

  if (candidate?.createViewer) {
    // Keep MolBio's reviewed runtime module-private. Obsidian Community
    // Plugins share one renderer global, so publishing $3Dmol here could
    // overwrite (or later be mistaken for) another plugin's runtime.
    return candidate;
  }

  throw new ThreeDmolLoadError(
    "3Dmol asset loaded but no createViewer API was available.",
  );
}

/**
 * Lazy-load the embedded 3Dmol.js runtime.
 * Idempotent — subsequent calls return the cached promise.
 */
export async function load3Dmol(
  _app: App,
  _pluginId?: string,
): Promise<ViewerRuntime> {
  if (loadPromise) return loadPromise;

  loadPromise = (async () => {
    const t0 = performance.now();
    const { default: loadEmbedded3DmolRuntime } =
      await import("molbio:asset/3dmol-runtime");
    // Never trust an ambient `$3Dmol` left by another Community Plugin or a
    // stale hot reload. Only the build-hardened embedded factory may become
    // MolBio's cached/global runtime.
    const normalized = normalize3DmolRuntime(loadEmbedded3DmolRuntime());
    const totalMs = Math.round(performance.now() - t0);
    console.debug(`[molbio] embedded 3Dmol runtime initialized in ${totalMs}ms`);
    return normalized;
  })().catch((err) => {
    loadPromise = null;
    throw err;
  });

  return loadPromise;
}

export class ThreeDmolLoadError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "ThreeDmolLoadError";
  }
}

export interface ProteinViewerOptions {
  /** When true, colour by B-factor (used as pLDDT in AlphaFold models). */
  colorByPlddt?: boolean;
  /** Background colour for the WebGL canvas. Default: "white". */
  backgroundColor?: string;
}

/**
 * Dispose a 3Dmol GLViewer created by MolBio's hardened embedded runtime.
 *
 * The branded hook removes global/canvas listeners, disconnects observers,
 * stops timers, clears the scene, releases the WebGL context, and is
 * idempotent. The `clear()` fallback exists only for narrow test doubles or an
 * already-created legacy viewer from a hot reload.
 */
export function disposeProteinViewer(viewer: {
  __molbioDispose?: () => void;
  clear?: () => unknown;
} | null | undefined): void {
  if (!viewer) return;
  if (typeof viewer.__molbioDispose === "function") {
    viewer.__molbioDispose();
    return;
  }
  if (typeof viewer.clear === "function") {
    viewer.clear();
  }
}

/**
 * Create a 3Dmol.js viewer inside `container` and render `pdbText`.
 *
 * IMPORTANT: The container element must already have non-zero dimensions
 * (set via CSS — e.g. height: 400px) BEFORE this function is called,
 * otherwise the WebGL canvas will be 0×0 and nothing renders.
 *
 * Call `load3Dmol()` and await it before calling this function.
 *
 * @returns The 3Dmol.js GLViewer instance.
 */
export function createProteinViewer(
  container: HTMLElement,
  $3Dmol: ViewerRuntime,
  pdbText: string,
  options?: ProteinViewerOptions,
): ReturnType<ViewerRuntime["createViewer"]> {
  const viewer = $3Dmol.createViewer(container, {
    backgroundColor: options?.backgroundColor ?? "white",
  });

  viewer.addModelsAsFrames(pdbText, "pdb");

  if (options?.colorByPlddt) {
    viewer.setStyle(
      {},
      {
        cartoon: {
          colorscheme: {
            prop: "b",
            gradient: "rwb",
            min: 50,
            max: 90,
          },
        },
      },
    );
  } else {
    viewer.setStyle({}, { cartoon: { color: "spectrum" } });
  }

  viewer.zoomTo();
  viewer.render();
  return viewer;
}

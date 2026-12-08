// main.ts registers a deferred loader for the bundled worker source on load.
// Views read it from here instead of importing the "molbio:" virtual module
// themselves, so they stay importable in Node tests where that scheme does not
// resolve.
let similarityGraphWorkerSource: string | null = null;
let similarityGraphWorkerSourceLoader: (() => Promise<string>) | null = null;
let similarityGraphWorkerSourcePromise: Promise<string | null> | null = null;

export function setSimilarityGraphWorkerSource(source: string | null): void {
  similarityGraphWorkerSource = source;
  if (source !== null) {
    similarityGraphWorkerSourceLoader = null;
    similarityGraphWorkerSourcePromise = null;
  }
}

export function setSimilarityGraphWorkerSourceLoader(loader: (() => Promise<string>) | null): void {
  similarityGraphWorkerSourceLoader = loader;
  similarityGraphWorkerSourcePromise = null;
  if (loader === null) similarityGraphWorkerSource = null;
}

export async function loadSimilarityGraphWorkerSource(): Promise<string | null> {
  if (similarityGraphWorkerSource !== null) return similarityGraphWorkerSource;
  const loader = similarityGraphWorkerSourceLoader;
  if (!loader) return null;
  similarityGraphWorkerSourcePromise ??= loader()
    .then((source) => {
      if (similarityGraphWorkerSourceLoader === loader) {
        similarityGraphWorkerSource = source;
      }
      return similarityGraphWorkerSource;
    })
    .catch(() => {
      similarityGraphWorkerSourcePromise = null;
      return null;
    });
  return similarityGraphWorkerSourcePromise;
}

export function getSimilarityGraphWorkerSource(): string | null {
  if (similarityGraphWorkerSource === null && similarityGraphWorkerSourceLoader && !similarityGraphWorkerSourcePromise) {
    void loadSimilarityGraphWorkerSource();
  }
  return similarityGraphWorkerSource;
}

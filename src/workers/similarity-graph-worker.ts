import { createSimilarityGraphSession, type SimilarityGraphInput } from "../plasmid/similarity-graph";

const session = createSimilarityGraphSession();

self.onmessage = (event: MessageEvent<{ id: number; input: SimilarityGraphInput }>) => {
  const { id, input } = event.data;
  try {
    const graph = session.buildWorker(input, (done, total) => self.postMessage({ id, progress: done, total }));
    self.postMessage({ id, graph });
  } catch (error) {
    self.postMessage({ id, error: String(error) });
  }
};

export {};

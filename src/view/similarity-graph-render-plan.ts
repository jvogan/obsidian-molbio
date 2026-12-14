import type { SimilarityGraphEdge } from "../plasmid/similarity-graph";

export const SIMILARITY_VISIBLE_EDGE_LIMIT = 1200;
export const SIMILARITY_HIT_CELL = 48;

/** Keep the most informative connections in a dense canvas. The full graph remains in the list and stats. */
export function visibleSimilarityEdges(edges: readonly SimilarityGraphEdge[]): SimilarityGraphEdge[] {
  if (edges.length <= SIMILARITY_VISIBLE_EDGE_LIMIT) return [...edges];
  return [...edges].sort((a, b) => b.similarity - a.similarity).slice(0, SIMILARITY_VISIBLE_EDGE_LIMIT);
}

export interface SimilarityHitNode { id: string; x: number; y: number }

export function buildSimilarityHitIndex<T extends SimilarityHitNode>(nodes: readonly T[]): Map<string, T[]> {
  const cells = new Map<string, T[]>();
  for (const node of nodes) {
    const key = `${Math.floor(node.x / SIMILARITY_HIT_CELL)},${Math.floor(node.y / SIMILARITY_HIT_CELL)}`;
    const bucket = cells.get(key) ?? [];
    bucket.push(node);
    cells.set(key, bucket);
  }
  return cells;
}

export function hitSimilarityNode<T extends SimilarityHitNode>(
  cells: ReadonlyMap<string, readonly T[]>, x: number, y: number, radius: number,
): T | null {
  const cx = Math.floor(x / SIMILARITY_HIT_CELL);
  const cy = Math.floor(y / SIMILARITY_HIT_CELL);
  let nearest: T | null = null;
  let nearestSq = radius * radius;
  const spread = Math.ceil(radius / SIMILARITY_HIT_CELL);
  for (let dx = -spread; dx <= spread; dx++) {
    for (let dy = -spread; dy <= spread; dy++) {
      for (const node of cells.get(`${cx + dx},${cy + dy}`) ?? []) {
        const distanceSq = (node.x - x) ** 2 + (node.y - y) ** 2;
        if (distanceSq <= nearestSq) {
          nearest = node;
          nearestSq = distanceSq;
        }
      }
    }
  }
  return nearest;
}

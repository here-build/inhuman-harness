/**
 * Reciprocal Rank Fusion (RRF), L2-safe cosine similarity, and Float32 vector serialization.
 */

export interface WeightedRankedList<TId extends string = string> {
  readonly items: readonly TId[];
  readonly weight?: number;
}

export type RankedListSpec<TId extends string = string> = readonly TId[] | WeightedRankedList<TId>;

export interface RrfFusedEntry<TId extends string = string> {
  readonly id: TId;
  readonly score: number;
}

/**
 * Fuses multiple ranked candidate ID lists using Reciprocal Rank Fusion:
 * `score(d) = sum_m weight_m / (k + rank_m(d))` where `rank_m` is 1-indexed.
 */
export function reciprocalRankFusion<TId extends string = string>(
  rankedLists: readonly RankedListSpec<TId>[],
  k = 60,
): RrfFusedEntry<TId>[] {
  const safeK = k > 0 && Number.isFinite(k) ? k : 60;
  const scores = new Map<TId, number>();
  const bestRanks = new Map<TId, number>();

  for (const spec of rankedLists) {
    const items = Array.isArray(spec) ? spec : (spec as WeightedRankedList<TId>).items;
    const weight = Array.isArray(spec) ? 1 : ((spec as WeightedRankedList<TId>).weight ?? 1);
    if (weight <= 0 || !Number.isFinite(weight) || items.length === 0) continue;

    const seenInList = new Set<TId>();
    let rank = 0;
    for (const id of items) {
      if (seenInList.has(id)) continue;
      seenInList.add(id);
      rank += 1;
      const contribution = weight / (safeK + rank);
      scores.set(id, (scores.get(id) ?? 0) + contribution);
      const prevBest = bestRanks.get(id);
      if (prevBest === undefined || rank < prevBest) {
        bestRanks.set(id, rank);
      }
    }
  }

  const out: RrfFusedEntry<TId>[] = [];
  for (const [id, score] of scores.entries()) {
    out.push({ id, score });
  }

  out.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const rankDiff =
      (bestRanks.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (bestRanks.get(b.id) ?? Number.MAX_SAFE_INTEGER);
    if (rankDiff !== 0) return rankDiff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return out;
}

/**
 * Computes cosine similarity between two equal-length vectors with L2 norm safety
 * (returns `0` for empty, mismatched, zero-norm, or non-finite inputs).
 */
export function cosineSimilarity(a: readonly number[] | Float32Array, b: readonly number[] | Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    if (!Number.isFinite(va) || !Number.isFinite(vb)) return 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA <= 0 || normB <= 0) return 0;
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom <= 0 || !Number.isFinite(denom)) return 0;
  const raw = dot / denom;
  if (!Number.isFinite(raw)) return 0;
  return Math.max(-1, Math.min(1, raw));
}

export function float32ToBuffer(vector: readonly number[] | Float32Array): Buffer {
  const f32 = vector instanceof Float32Array ? vector : Float32Array.from(vector);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function bufferToFloat32(bytes: Uint8Array): Float32Array {
  if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) {
    return new Float32Array(0);
  }
  if (bytes.byteOffset % 4 === 0) {
    return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
  }
  const aligned = new Uint8Array(bytes.byteLength);
  aligned.set(bytes);
  return new Float32Array(aligned.buffer, 0, aligned.byteLength / 4);
}

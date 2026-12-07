/**
 * Fisher–Yates: a uniformly random permutation of `items`, as a new array. `sort(() => Math.random() - 0.5)`
 * is biased (some orders come up far more often than others), this isn't. `random` is injectable for tests.
 */
export function shuffle<T>(items: readonly T[], random: () => number = Math.random): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

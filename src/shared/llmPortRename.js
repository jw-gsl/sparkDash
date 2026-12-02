/**
 * Detect an unambiguous LLM port rename between two port lists.
 *
 * A rename is exactly one port removed and exactly one port added (any list
 * length, so one port of several can move). Anything else — pure adds, pure
 * removals, two ports swapped out at once — is not treated as a rename, so
 * history and API keys are never guessed onto the wrong endpoint.
 *
 * Shared by the server (API key + daily rollup migration) and the browser
 * (in-memory tok/s history migration) so both sides agree on the same rule.
 *
 * @param {unknown} prevPorts
 * @param {unknown} nextPorts
 * @returns {{ from: number, to: number } | null}
 */
export function detectLlmPortRename(prevPorts, nextPorts) {
  const prev = toPorts(prevPorts);
  const next = toPorts(nextPorts);
  const removed = prev.filter((p) => !next.includes(p));
  const added = next.filter((p) => !prev.includes(p));
  if (removed.length === 1 && added.length === 1) {
    return { from: removed[0], to: added[0] };
  }
  return null;
}

function toPorts(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const v of value) {
    const n = typeof v === "string" ? parseInt(v, 10) : Number(v);
    if (Number.isInteger(n) && n >= 1 && n <= 65535 && !out.includes(n)) out.push(n);
  }
  return out;
}

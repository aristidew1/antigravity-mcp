// Quota-aware model routing: pick the model for a run from the live catalogue and the quota
// left in each pool, and pick the fallback when a pool runs dry mid-session.

export const POOLS = ["Gemini Models", "Claude and GPT models"];
export const poolOf = (model) => (/^gemini/i.test(model || "") ? POOLS[0] : POOLS[1]);

// Strongest or fastest first. Anything else in the live catalogue is ranked by its suffix.
const PREFERENCE = {
  strong: [
    "gemini-4-neon-high",
    "gemini-pro-orchestrator",
    "gemini-4-carbon-high",
    "claude-opus-5-5-high",
    "claude-opus-5-5-medium",
    "claude-sonnet-5-5-high",
  ],
  fast: ["gemini-4-neon-low", "gemini-4-hydrogen-low", "gemini-4-neon-medium", "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium"],
};
const SUFFIX = { strong: ["max", "xhigh", "high", "medium", "low"], fast: ["low", "medium", "high", "xhigh", "max"] };

function rank(model, prefer) {
  const i = PREFERENCE[prefer].indexOf(model);
  if (i >= 0) return i;
  const j = SUFFIX[prefer].findIndex((s) => model.endsWith(`-${s}`));
  return 100 + (j < 0 ? SUFFIX[prefer].length : j);
}

/** Remaining quota per pool, as the lowest percentage across its windows (5-hour, weekly). */
export function poolHeadroom(quota) {
  const out = {};
  for (const pool of POOLS) {
    const pcts = (quota || []).filter((q) => q.group === pool).map((q) => Number.parseFloat(q.remaining));
    out[pool] = pcts.length && pcts.every(Number.isFinite) ? Math.min(...pcts) : null; // null: unknown
  }
  return out;
}

/**
 * → { model, pool, reason } | { error }
 * Pools with no quota left are skipped; among the others the one with the most headroom wins.
 */
export function routeModel(catalogue, quota, { prefer = "strong", excludePools = [] } = {}) {
  if (!catalogue?.length) return { error: "agy could not list its models, so model \"auto\" cannot route; pass a model." };
  if (!PREFERENCE[prefer]) prefer = "strong";
  const head = poolHeadroom(quota);
  const pools = POOLS.filter((p) => !excludePools.includes(p) && head[p] !== 0 && catalogue.some((m) => poolOf(m.model) === p)).sort(
    (a, b) => (head[b] ?? 50) - (head[a] ?? 50),
  );
  if (!pools.length) {
    const why = POOLS.map((p) => `${p}: ${head[p] === null ? "unknown" : `${head[p]}%`}`).join(", ");
    return { error: `No quota pool has quota left (${why}). Wait for the reset shown by antigravity_models.` };
  }
  const pool = pools[0];
  const model = catalogue
    .filter((m) => poolOf(m.model) === pool)
    .map((m) => m.model)
    .sort((a, b) => rank(a, prefer) - rank(b, prefer))[0];
  const why = POOLS.map((p) => `${p} ${head[p] === null ? "?" : `${head[p]}%`}`).join(", ");
  return { model, pool, reason: `${prefer} model from the pool with the most quota left (${why})` };
}

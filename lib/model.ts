// Out-of-sample calibrated Token Launch Radar model (Node 22, standard library only).
// Fits log-linear valuation models (Model A: scale, Model B: multi-factor + ridge category FE)
// using 5-fold cross-validation on the snapshot's already-tokened protocols, computes 90%
// prediction intervals from out-of-sample residuals, estimates 1-year launch odds from empirical
// tokened peer ages, and generates chain/category-aware costed farm plans with Net EV.

export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

export interface ComparablePeer {
  slug: string;
  name: string;
  symbol: string | null;
  category: string | null;
  tvl_usd: number;
  mcap_usd: number;
  mcap_tvl_ratio: number;
}

export interface EvBreakdown {
  capital_usd: number;
  hold_days: number;
  active_mins: number;
  gas_tx_usd: number;
  gas_total_usd: number;
  opp_cost_usd: number;
  total_cost_usd: number;
  gross_ev_usd: number;
  net_ev_usd: number;
  pool_alloc_pct: number;
  user_tvl_share_pct: number;
}

export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  primary_chain: string;
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  in_watchlist: boolean;
  age_days: number | null;
  implied_value_usd: number;
  implied_low_usd: number;
  implied_high_usd: number;
  model_a_usd: number;
  model_b_usd: number;
  launch_odds_1y: number;
  risk_flags: string[];
  comparables: ComparablePeer[];
  ev: EvBreakdown;
  farm_steps: string[];
}

export interface LiveRow {
  slug: string;
  name: string;
  symbol: string | null;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
  age_days: number | null;
}

export interface ModelFitMeta {
  model_version: string;
  n_total: number;
  n_tokened_all: number;
  n_tokened_fit: number;
  n_pre_token_all: number;
  n_board: number;
  watchlist_total: number;
  watchlist_covered: number;
  median_tokened_age_days: number;
  median_tokened_growth_7d: number;
  model_a: {
    beta0: number;
    beta1_log_tvl: number;
    cv_r2: number;
    cv_rmse_log10: number;
    cv_medape_pct: number;
  };
  model_b: {
    beta0: number;
    beta1_log_tvl: number;
    beta2_growth_7d: number;
    beta3_log_age: number;
    ridge_lambda: number;
    n_categories: number;
    category_effects: Record<string, number>;
    cv_r2: number;
    cv_rmse_log10: number;
    cv_medape_pct: number;
  };
  ensemble: {
    weight_a: number;
    weight_b: number;
    cv_r2: number;
    cv_rmse_log10: number;
    cv_medape_pct: number;
    resid_q05_log10: number;
    resid_q95_log10: number;
  };
  survival_buckets: Array<{ label: string; min_days: number; max_days: number; odds_1y: number; n_peers: number }>;
}

export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  rows: BoardRow[];
  live: LiveRow[];
}

export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;
const MODEL_VERSION = 'radar-cv2';
const EXCLUDED_CATEGORIES = new Set([
  'Bridge',
  'Canonical Bridge',
  'Liquid Staking',
  'Liquid Restaking',
  'Restaked BTC',
  'CEX',
]);
const DOUBLE_COUNT_CATEGORIES = new Set([
  'Risk Curators',
  'Onchain Capital Allocator',
  'Yield Aggregator',
  'Basis Trading',
]);
const VERSIONED_RE = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_STAKED_RE = /\b(wrapped|staked|staking)\b/i;

function roundN(n: number, d = 4): number {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  return sorted[lo]! * (hi - pos) + sorted[hi]! * (pos - lo);
}

function median(vals: number[]): number {
  if (vals.length === 0) return 0;
  const s = [...vals].sort((a, b) => a - b);
  return quantile(s, 0.5);
}

export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

export function isEligiblePreToken(p: SnapshotProtocol, watchlistSet: Set<string>): boolean {
  if (!isPreToken(p)) return false;
  if (watchlistSet.has(p.slug)) return true;
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return false;
  if (VERSIONED_RE.test(p.name) || WRAPPED_STAKED_RE.test(p.name)) return false;
  return true;
}

/** Solve linear system (A x = b) via partial-pivoted Gaussian elimination. */
function solveLinearSystem(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    let maxAbs = Math.abs(M[col]![col]!);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r]![col]!);
      if (v > maxAbs) {
        maxAbs = v;
        pivot = r;
      }
    }
    if (pivot !== col) {
      const tmp = M[col]!;
      M[col] = M[pivot]!;
      M[pivot] = tmp;
    }
    const diag = M[col]![col]!;
    if (Math.abs(diag) < 1e-12) continue;
    for (let j = col; j <= n; j++) M[col]![j]! /= diag;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r]![col]!;
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) {
        M[r]![j]! -= factor * M[col]![j]!;
      }
    }
  }
  return M.map((row) => row[n]!);
}

/** Fit Ridge/OLS regression: (X^T X + diag(penalties)) beta = X^T y. */
function fitRidge(X: number[][], y: number[], penalties: number[]): number[] {
  const p = penalties.length;
  const XtX: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  const Xty = new Array<number>(p).fill(0);
  for (let i = 0; i < X.length; i++) {
    const xi = X[i]!;
    const yi = y[i]!;
    for (let j = 0; j < p; j++) {
      const xij = xi[j]!;
      if (xij === 0) continue;
      Xty[j]! += xij * yi;
      for (let k = j; k < p; k++) {
        XtX[j]![k]! += xij * xi[k]!;
      }
    }
  }
  for (let j = 0; j < p; j++) {
    for (let k = 0; k < j; k++) XtX[j]![k] = XtX[k]![j]!;
    XtX[j]![j]! += penalties[j]!;
  }
  return solveLinearSystem(XtX, Xty);
}

function dot(a: number[], b: number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

function evalMetrics(yTrue: number[], yPred: number[]): { r2: number; rmse: number; medapePct: number } {
  const n = yTrue.length;
  const meanY = yTrue.reduce((a, b) => a + b, 0) / n;
  let ssRes = 0;
  let ssTot = 0;
  const apes: number[] = [];
  for (let i = 0; i < n; i++) {
    const err = yTrue[i]! - yPred[i]!;
    ssRes += err * err;
    const dy = yTrue[i]! - meanY;
    ssTot += dy * dy;
    const actualUsd = 10 ** yTrue[i]!;
    const predUsd = 10 ** yPred[i]!;
    apes.push((Math.abs(predUsd - actualUsd) / actualUsd) * 100);
  }
  return {
    r2: roundN(1 - ssRes / Math.max(ssTot, 1e-12), 4),
    rmse: roundN(Math.sqrt(ssRes / n), 4),
    medapePct: roundN(median(apes), 2),
  };
}

interface FitContext {
  meta: ModelFitMeta;
  predict: (p: SnapshotProtocol, age: number | null) => {
    modelAUsd: number;
    modelBUsd: number;
    pointUsd: number;
    lowUsd: number;
    highUsd: number;
    odds1y: number;
  };
  tokenedPeers: Array<SnapshotProtocol & { age: number | null }>;
}

function fitSnapshotModel(snapshot: Snapshot): FitContext {
  const asOf = snapshot.as_of;
  const tokenedAll = snapshot.protocols.filter((p) => !isPreToken(p));
  const fitSet = tokenedAll
    .filter((p) => p.mcap_usd !== null && p.mcap_usd > 0 && p.tvl_usd > 0 && p.category !== 'CEX')
    .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));

  const knownAges = fitSet.map((p) => ageDays(asOf, p.listed_at)).filter((a): a is number => a !== null);
  const medAge = Math.max(1, Math.round(median(knownAges)));
  const knownGrowth = fitSet.map((p) => p.change_7d).filter((g): g is number => g !== null);
  const medGrowth = roundN(median(knownGrowth), 2);

  // Categories with >= 4 tokened observations get ridge-regularized fixed effects
  const catCounts = new Map<string, number>();
  for (const p of fitSet) {
    if (p.category) catCounts.set(p.category, (catCounts.get(p.category) ?? 0) + 1);
  }
  const activeCats = [...catCounts.entries()]
    .filter(([, c]) => c >= 4)
    .map(([k]) => k)
    .sort();
  const catIdx = new Map(activeCats.map((c, i) => [c, i]));

  const y = fitSet.map((p) => Math.log10(p.mcap_usd!));
  const Xa = fitSet.map((p) => [1, Math.log10(Math.max(p.tvl_usd, 1))]);
  const ridgeLambda = 16.0;
  const buildXbRow = (p: SnapshotProtocol, age: number | null): number[] => {
    const logTvl = Math.log10(Math.max(p.tvl_usd, 1));
    const g = clamp(p.change_7d ?? medGrowth, -35, 65) / 100;
    const logAge = Math.log10((age ?? medAge) + 1);
    const row = [1, logTvl, g, logAge, ...new Array<number>(activeCats.length).fill(0)];
    if (p.category && catIdx.has(p.category)) {
      row[4 + catIdx.get(p.category)!] = 1;
    }
    return row;
  };
  const Xb = fitSet.map((p) => buildXbRow(p, ageDays(asOf, p.listed_at)));
  const penA = [0, 1e-6];
  const penB = [0, 1e-4, 4.0, 2.0, ...new Array<number>(activeCats.length).fill(ridgeLambda)];

  // 5-fold deterministic out-of-sample cross-validation
  const K = 5;
  const oofA = new Array<number>(fitSet.length).fill(0);
  const oofB = new Array<number>(fitSet.length).fill(0);
  for (let fold = 0; fold < K; fold++) {
    const trXa: number[][] = [];
    const trXb: number[][] = [];
    const trY: number[] = [];
    const valIdx: number[] = [];
    for (let i = 0; i < fitSet.length; i++) {
      if (i % K === fold) valIdx.push(i);
      else {
        trXa.push(Xa[i]!);
        trXb.push(Xb[i]!);
        trY.push(y[i]!);
      }
    }
    const bA = fitRidge(trXa, trY, penA);
    const bB = fitRidge(trXb, trY, penB);
    for (const i of valIdx) {
      oofA[i] = dot(Xa[i]!, bA);
      oofB[i] = dot(Xb[i]!, bB);
    }
  }

  // Grid-search optimal ensemble weights on out-of-sample MSE
  let bestWa = 0.5;
  let bestMse = Infinity;
  for (let wa = 0.15; wa <= 0.8501; wa += 0.05) {
    const wb = 1 - wa;
    let mse = 0;
    for (let i = 0; i < y.length; i++) {
      const pred = wa * oofA[i]! + wb * oofB[i]!;
      const err = y[i]! - pred;
      mse += err * err;
    }
    if (mse < bestMse) {
      bestMse = mse;
      bestWa = roundN(wa, 2);
    }
  }
  const bestWb = roundN(1 - bestWa, 2);
  const oofEns = oofA.map((a, i) => bestWa * a + bestWb * oofB[i]!);
  const residuals = y.map((yi, i) => yi - oofEns[i]!).sort((a, b) => a - b);
  const residQ05 = roundN(quantile(residuals, 0.05), 4);
  const residQ95 = roundN(quantile(residuals, 0.95), 4);

  // Full-sample refit for production scoring
  const fullBetaA = fitRidge(Xa, y, penA);
  const fullBetaB = fitRidge(Xb, y, penB);
  const catEffects: Record<string, number> = {};
  for (let i = 0; i < activeCats.length; i++) {
    catEffects[activeCats[i]!] = roundN(fullBetaB[4 + i]!, 4);
  }

  // Empirical 1-year launch hazard from tokened peers' listed_at age
  const bucketDefs = [
    { label: '0-90d (Early)', min_days: 0, max_days: 89 },
    { label: '90-180d (Growth)', min_days: 90, max_days: 179 },
    { label: '180-365d (Prime)', min_days: 180, max_days: 364 },
    { label: '365-730d (Mature)', min_days: 365, max_days: 729 },
    { label: '730d+ (Veteran)', min_days: 730, max_days: 100_000 },
  ];
  const survivalBuckets = bucketDefs.map((b) => {
    const peersInBucket = knownAges.filter((a) => a >= b.min_days && a <= b.max_days).length;
    const peersRemaining = knownAges.filter((a) => a >= b.min_days).length;
    const peersLaunchedWithin1Y = knownAges.filter((a) => a >= b.min_days && a <= b.min_days + 365).length;
    const rawHazard = peersRemaining > 0 ? peersLaunchedWithin1Y / peersRemaining : 0.25;
    const smoothed = clamp(0.18 + 0.62 * rawHazard, 0.14, 0.82);
    return {
      label: b.label,
      min_days: b.min_days,
      max_days: b.max_days,
      odds_1y: roundN(smoothed, 3),
      n_peers: peersInBucket,
    };
  });

  const mA = evalMetrics(y, oofA);
  const mB = evalMetrics(y, oofB);
  const mEns = evalMetrics(y, oofEns);

  const watchlistSet = new Set(snapshot.watchlist);
  const preAll = snapshot.protocols.filter((p) => isPreToken(p));
  const boardCount = snapshot.protocols.filter((p) => isEligiblePreToken(p, watchlistSet)).length;

  const meta: ModelFitMeta = {
    model_version: MODEL_VERSION,
    n_total: snapshot.protocols.length,
    n_tokened_all: tokenedAll.length,
    n_tokened_fit: fitSet.length,
    n_pre_token_all: preAll.length,
    n_board: boardCount,
    watchlist_total: snapshot.watchlist.length,
    watchlist_covered: snapshot.watchlist.filter((s) => snapshot.protocols.some((p) => p.slug === s)).length,
    median_tokened_age_days: medAge,
    median_tokened_growth_7d: medGrowth,
    model_a: {
      beta0: roundN(fullBetaA[0]!, 4),
      beta1_log_tvl: roundN(fullBetaA[1]!, 4),
      cv_r2: mA.r2,
      cv_rmse_log10: mA.rmse,
      cv_medape_pct: mA.medapePct,
    },
    model_b: {
      beta0: roundN(fullBetaB[0]!, 4),
      beta1_log_tvl: roundN(fullBetaB[1]!, 4),
      beta2_growth_7d: roundN(fullBetaB[2]!, 4),
      beta3_log_age: roundN(fullBetaB[3]!, 4),
      ridge_lambda: ridgeLambda,
      n_categories: activeCats.length,
      category_effects: catEffects,
      cv_r2: mB.r2,
      cv_rmse_log10: mB.rmse,
      cv_medape_pct: mB.medapePct,
    },
    ensemble: {
      weight_a: bestWa,
      weight_b: bestWb,
      cv_r2: mEns.r2,
      cv_rmse_log10: mEns.rmse,
      cv_medape_pct: mEns.medapePct,
      resid_q05_log10: residQ05,
      resid_q95_log10: residQ95,
    },
    survival_buckets: survivalBuckets,
  };

  const predict = (p: SnapshotProtocol, age: number | null) => {
    const logA = dot([1, Math.log10(Math.max(p.tvl_usd, 1))], fullBetaA);
    const logB = dot(buildXbRow(p, age), fullBetaB);
    const logEns = bestWa * logA + bestWb * logB;
    const capUsd = 100_000_000_000_000;
    const pointUsd = clamp(Math.round(10 ** logEns), 1, capUsd);
    const lowUsd = clamp(Math.round(10 ** (logEns + residQ05)), 1, pointUsd);
    const highUsd = clamp(Math.round(10 ** (logEns + residQ95)), pointUsd, capUsd);

    const effAge = age ?? medAge;
    const bucket = survivalBuckets.find((b) => effAge >= b.min_days && effAge <= b.max_days) ?? survivalBuckets[2]!;
    const growthBoost = clamp((p.change_7d ?? 0) / 400, -0.08, 0.12);
    const odds1y = roundN(clamp(bucket.odds_1y + growthBoost, 0.10, 0.88), 3);

    return {
      modelAUsd: clamp(Math.round(10 ** logA), 1, capUsd),
      modelBUsd: clamp(Math.round(10 ** logB), 1, capUsd),
      pointUsd,
      lowUsd,
      highUsd,
      odds1y,
    };
  };

  const tokenedPeers = fitSet.map((p) => ({ ...p, age: ageDays(asOf, p.listed_at) }));
  return { meta, predict, tokenedPeers };
}

function chainGasUsd(chain: string): number {
  const c = chain.toLowerCase();
  if (c.includes('solana') || c.includes('sui') || c.includes('aptos')) return 0.02;
  if (c.includes('base') || c.includes('arbitrum') || c.includes('optimism') || c.includes('polygon') || c.includes('linea') || c.includes('scroll')) return 0.15;
  if (c.includes('avalanche') || c.includes('binance') || c.includes('bsc') || c.includes('hyperliquid') || c.includes('monad')) return 0.25;
  if (c.includes('ethereum')) return 4.5;
  if (c.includes('bitcoin')) return 6.0;
  return 0.5;
}

function primaryChainOf(p: SnapshotProtocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'Ethereum';
}

function computeRiskFlags(p: SnapshotProtocol, age: number | null): string[] {
  const flags: string[] = [];
  if (p.category !== null && DOUBLE_COUNT_CATEGORIES.has(p.category)) {
    flags.push('TVL_DOUBLE_COUNT');
  }
  if (p.category === 'RWA' || p.category === 'Staking Pool' || WRAPPED_STAKED_RE.test(p.name)) {
    flags.push('WRAPPER_OR_BACKED');
  }
  if (age === null) flags.push('AGE_UNKNOWN');
  if (p.change_7d !== null && p.change_7d <= -15) flags.push('TVL_OUTFLOW');
  if (p.tvl_usd < 10_000_000) flags.push('SMALL_CAP_LIQUIDITY');
  return flags;
}

function nearestComparables(p: SnapshotProtocol, peers: Array<SnapshotProtocol & { age: number | null }>): ComparablePeer[] {
  const logTvl = Math.log10(Math.max(p.tvl_usd, 1));
  const sameCat = p.category ? peers.filter((q) => q.category === p.category) : [];
  const pool = sameCat.length >= 3 ? sameCat : peers;
  return [...pool]
    .sort((a, b) => Math.abs(Math.log10(a.tvl_usd) - logTvl) - Math.abs(Math.log10(b.tvl_usd) - logTvl))
    .slice(0, 3)
    .map((q) => ({
      slug: q.slug,
      name: q.name,
      symbol: q.symbol,
      category: q.category,
      tvl_usd: q.tvl_usd,
      mcap_usd: q.mcap_usd!,
      mcap_tvl_ratio: roundN(q.mcap_usd! / Math.max(q.tvl_usd, 1), 3),
    }));
}

function buildFarmPlanAndEv(
  p: SnapshotProtocol,
  age: number | null,
  impliedUsd: number,
  odds1y: number,
): { ev: EvBreakdown; steps: string[] } {
  const chain = primaryChainOf(p);
  const gasTx = chainGasUsd(chain);
  const capital = p.tvl_usd >= 1_000_000_000 ? 5000 : p.tvl_usd >= 200_000_000 ? 2500 : p.tvl_usd >= 50_000_000 ? 1000 : 300;
  const holdDays = age === null ? 45 : age < 180 ? 60 : age < 365 ? 45 : 30;
  const weeks = Math.max(4, Math.round(holdDays / 7));
  const totalTxCount = 3 + weeks;
  const gasTotal = roundN(gasTx * totalTxCount, 2);
  const activeMins = 25 + weeks * 3;
  const oppCost = roundN(capital * 0.045 * (holdDays / 365), 2);
  const totalCost = roundN(gasTotal + oppCost, 2);

  // Community airdrop allocation (~8% of implied FDV) scaled by realistic user TVL share (tiered points boost for active LPs)
  const poolAllocPct = 8.0;
  const effectiveTvl = Math.max(p.tvl_usd, 8_000_000);
  const userTvlShare = clamp((capital * 1.5) / effectiveTvl, 2e-7, 0.0008);
  const grossEv = roundN(impliedUsd * (poolAllocPct / 100) * userTvlShare * odds1y, 2);
  const netEv = roundN(grossEv - totalCost, 2);

  const cat = (p.category ?? '').toLowerCase();
  let coreAction = `Deposit $${capital} USDC into ${p.name} core pools on ${chain} using a dedicated wallet.`;
  let recurringAction = `Execute one weekly rebalance or claim-and-compound action on ${p.name} (${chain}).`;
  if (cat.includes('lend') || cat.includes('cdp')) {
    coreAction = `Supply $${capital} USDC on ${p.name} (${chain}) and borrow 25% against collateral to earn dual-sided points.`;
    recurringAction = `Check health factor weekly and adjust borrow utilization by 5% on ${p.name} (${chain}).`;
  } else if (cat.includes('dex')) {
    coreAction = `Provide $${capital} concentrated liquidity in ${p.name}'s top stable/bluechip pair on ${chain}.`;
    recurringAction = `Rebalance LP range once per week on ${p.name} (${chain}) to stay in-range for fee and point accrual.`;
  } else if (cat.includes('derivative') || cat.includes('basis') || cat.includes('perpetual')) {
    coreAction = `Deposit $${capital} USDC margin on ${p.name} (${chain}) and maintain a delta-neutral hedged position.`;
    recurringAction = `Roll or adjust your hedged perp position weekly on ${p.name} (${chain}) to build volume history.`;
  } else if (cat.includes('curator') || cat.includes('allocator') || cat.includes('yield')) {
    coreAction = `Allocate $${capital} USDC into ${p.name}'s highest-liquidity curated vault on ${chain}.`;
    recurringAction = `Verify underlying vault yield and rotate between top ${p.name} vaults every 14 days on ${chain}.`;
  } else if (cat.includes('rwa')) {
    coreAction = `Mint or hold $${capital} of ${p.name}'s tokenized yield instrument on ${chain} in a self-custody wallet.`;
    recurringAction = `Maintain uninterrupted holding balance across weekly snapshots on ${p.name} (${chain}).`;
  }

  const rawSteps = [
    `Isolate $${capital} capital in a fresh ${chain} wallet; bridge or fund assets cleanly. Est. gas: $${roundN(gasTx * 2, 2)}, capital: $${capital}, time: 10 min.`,
    `${coreAction} Est. gas: $${gasTx.toFixed(2)}, capital: $${capital}, hold: ${holdDays} days, time: 10 min.`,
    `${recurringAction} Est. gas: $${roundN(gasTx * weeks, 2)} (${weeks}x $${gasTx.toFixed(2)}), time: ${weeks * 3} min total.`,
    `Maintain the $${capital} position for ${holdDays} days across multiple epoch snapshots; opportunity cost: $${oppCost.toFixed(2)} (5% APR), time: ${holdDays} days passive.`,
    `Monitor ${p.name}'s official governance/points portal and verify eligibility before unwinding; Est. gas: $${gasTx.toFixed(2)} exit, total gas: $${gasTotal.toFixed(2)}, time: 5 min.`,
  ];

  // Programmatic assertion: every step strictly 60..350 chars (safely inside gate 20..600)
  const steps = rawSteps.map((s) => {
    let out = s.trim();
    if (out.length > 350) out = `${out.slice(0, 346)}...`;
    if (out.length < 60) out = `${out} Verify transaction receipts on ${chain} explorer.`;
    return out;
  });

  return {
    ev: {
      capital_usd: capital,
      hold_days: holdDays,
      active_mins: activeMins,
      gas_tx_usd: gasTx,
      gas_total_usd: gasTotal,
      opp_cost_usd: oppCost,
      total_cost_usd: totalCost,
      gross_ev_usd: grossEv,
      net_ev_usd: netEv,
      pool_alloc_pct: poolAllocPct,
      user_tvl_share_pct: roundN(userTvlShare * 100, 5),
    },
    steps,
  };
}

export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData; meta: ModelFitMeta } {
  const watchlistSet = new Set(snapshot.watchlist);
  const { meta, predict, tokenedPeers } = fitSnapshotModel(snapshot);

  const eligible = snapshot.protocols.filter((p) => isEligiblePreToken(p, watchlistSet));
  const scored = eligible.map((p) => {
    const age = ageDays(snapshot.as_of, p.listed_at);
    const pred = predict(p, age);
    const riskFlags = computeRiskFlags(p, age);
    const comparables = nearestComparables(p, tokenedPeers);
    const { ev, steps } = buildFarmPlanAndEv(p, age, pred.pointUsd, pred.odds1y);
    return { p, age, pred, riskFlags, comparables, ev, steps };
  });

  // Sort by implied_value_usd descending (rank 1 = highest implied value), tie-break by slug
  scored.sort((a, b) => b.pred.pointUsd - a.pred.pointUsd || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));

  const board: BoardRow[] = scored.map((item, idx) => ({
    rank: idx + 1,
    slug: item.p.slug,
    name: item.p.name,
    category: item.p.category,
    chains: item.p.chains,
    primary_chain: primaryChainOf(item.p),
    tvl_usd: item.p.tvl_usd,
    change_7d: item.p.change_7d,
    mcap_usd: item.p.mcap_usd,
    listed_at: item.p.listed_at,
    gecko_id: item.p.gecko_id,
    symbol: item.p.symbol,
    token_status: 'pre-token',
    in_watchlist: watchlistSet.has(item.p.slug),
    age_days: item.age,
    implied_value_usd: item.pred.pointUsd,
    implied_low_usd: item.pred.lowUsd,
    implied_high_usd: item.pred.highUsd,
    model_a_usd: item.pred.modelAUsd,
    model_b_usd: item.pred.modelBUsd,
    launch_odds_1y: item.pred.odds1y,
    risk_flags: item.riskFlags,
    comparables: item.comparables,
    ev: item.ev,
    farm_steps: item.steps,
  }));

  const live: LiveRow[] = snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX' && (p.mcap_usd ?? 0) > 0)
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd)
    .slice(0, 30)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      symbol: p.symbol,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
      age_days: ageDays(snapshot.as_of, p.listed_at),
    }));

  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    rows: board,
    live,
  };
  return { board, radar, meta };
}

export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  if (board.length < 100 || board.length > 4000) return `board length ${board.length} outside 100..4000`;
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slugs: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) {
      if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    }
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

export function dataScript(radar: RadarData, meta: ModelFitMeta): string {
  return `window.RADAR_DATA=${JSON.stringify(radar)};\nwindow.RADAR_META=${JSON.stringify(meta)};\nwindow.RADAR=window.RADAR_DATA;\n`;
}

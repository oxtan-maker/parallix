/**
 * TASK-2916: read-only analysis of Parallix agent-stage telemetry.
 *
 * Reads `usage_statistics` from the operator database read-only and writes
 * aggregate-only statistics for the static article at
 * site/articles/agent-time-cost-distribution/data.json. A parsed row is one
 * accumulated agent-stage measurement keyed by repository, mission, stage and
 * actor/model identity; repeated launches of the same identity sum into it.
 * No raw rows, repository names, mission names or paths are emitted.
 *
 * Usage:
 *   npx tsx scripts/agent-time-cost-distribution.ts [--db <path>] [--out <path>]
 *
 * Defaults: <PARALLIX_HOME or $HOME/.local/state/parallix>/parallix.db and
 * site/articles/agent-time-cost-distribution/data.json.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const BOOTSTRAP_B = 999;
const STRATA_BOOTSTRAP_B = 99;
const TAIL_BOOTSTRAP_B = 499;
const SUM_BOOTSTRAP_B = 1000;
const SEED = 2916;

interface Row { id: number; date: string | null; repo: string; mission: string; stage: string | null; actor_key: string; provider: string; model: string; duration_minutes: number | null; cost_usd: number | null; run_id: string | null; mission_status: string | null; }
function compareDates(a: string | null, b: string | null): number {
  const am = a === null || a === '';
  const bm = b === null || b === '';
  if (am || bm) { return am === bm ? 0 : (am ? 1 : -1); }
  return a! < b! ? -1 : (a! > b! ? 1 : 0);
}
function compareRowsByDateId(a: Row, b: Row): number { return compareDates(a.date, b.date) || a.id - b.id; }

// ---------- deterministic RNG ----------
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- basic descriptive statistics ----------
function sorted(values: readonly number[]): number[] { return [...values].sort((a, b) => a - b); }
function quantileSorted(s: readonly number[], p: number): number {
  if (s.length === 0) { return NaN; }
  if (s.length === 1) { return s[0]!; }
  const pos = (s.length - 1) * p;
  const lo = Math.floor(pos);
  const hi = Math.min(s.length - 1, lo + 1);
  return s[lo]! + (s[hi]! - s[lo]!) * (pos - lo);
}
function mean(values: readonly number[]): number { return values.reduce((a, b) => a + b, 0) / values.length; }
function skewness(values: readonly number[]): number {
  const n = values.length;
  const m = mean(values);
  const m2 = values.reduce((a, v) => a + (v - m) ** 2, 0) / n;
  const m3 = values.reduce((a, v) => a + (v - m) ** 3, 0) / n;
  return m2 > 0 ? m3 / m2 ** 1.5 : 0;
}
function skewnessBootstrap(values: readonly number[], B: number, seed: number) {
  if (values.length === 0) {
    return { B, skewness: null, ci95_low: null, ci95_high: null, all_resamples_positive: null };
  }
  const rng = mulberry32(seed);
  const n = values.length;
  const draws: number[] = [];
  for (let b = 0; b < B; b += 1) {
    const sample = new Array<number>(n);
    for (let i = 0; i < n; i += 1) { sample[i] = values[Math.floor(rng() * n)]!; }
    draws.push(skewness(sample));
  }
  const s = sorted(draws);
  return { B, skewness: skewness(values), ci95_low: quantileSorted(s, 0.025), ci95_high: quantileSorted(s, 0.975), all_resamples_positive: s[0]! > 0 };
}

function summarize(values: readonly number[], extraQuantiles: readonly number[] = [0.05, 0.1, 0.25, 0.5, 0.75, 0.9, 0.95, 0.99]): Record<string, number | null> {
  if (values.length === 0) {
    const empty: Record<string, number | null> = { n: 0, mean: null, median: null, skewness: null, min: null, max: null, total: null };
    for (const p of extraQuantiles) { empty[`p${Number((p * 100).toFixed(2))}`] = null; }
    return empty;
  }
  const s = sorted(values);
  const total = values.reduce((a, b) => a + b, 0);
  const out: Record<string, number | null> = { n: values.length, mean: mean(values), median: quantileSorted(s, 0.5), skewness: skewness(values), min: s[0] ?? 0, max: s[s.length - 1] ?? 0, total };
  for (const p of extraQuantiles) { out[`p${Number((p * 100).toFixed(2))}`] = quantileSorted(s, p); }
  return out;
}
function tailShare(values: readonly number[], fraction: number): number | null {
  if (values.length === 0) { return null; }
  const s = sorted(values);
  const total = s.reduce((a, b) => a + b, 0);
  if (total <= 0) { return null; }
  const k = Math.max(1, Math.ceil(s.length * fraction));
  return s.slice(s.length - k).reduce((a, b) => a + b, 0) / total;
}

// ---------- special functions ----------
const LANCZOS = [676.5203681218851, -1259.1392167224028, 771.32342877765313, -176.61502916214059, 12.507343278686905, -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];
function lgamma(x: number): number {
  if (x < 0.5) { return Math.log(Math.PI / Math.sin(Math.PI * x)) - lgamma(1 - x); }
  const z = x - 1; let sum = 0.99999999999980993;
  for (let i = 0; i < LANCZOS.length; i += 1) { sum += LANCZOS[i]! / (z + i + 1); }
  const t = z + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(sum);
}
function digamma(x: number): number {
  let result = 0;
  while (x < 8) { result -= 1 / x; x += 1; }
  const inv = 1 / x; const inv2 = inv * inv;
  result += Math.log(x) - 0.5 * inv - inv2 * (1 / 12 - inv2 * (1 / 120 - inv2 * (1 / 252 - inv2 * (1 / 240 - inv2 / 132))));
  return result;
}
function trigamma(x: number): number {
  let result = 0;
  while (x < 8) { result += 1 / (x * x); x += 1; }
  const inv = 1 / x; const inv2 = inv * inv;
  result += inv + inv2 * (0.5 + inv * (1 / 6 - inv2 * (1 / 30 - inv2 * (1 / 42 - inv2 / 30))));
  return result;
}
function gammaCdf(x: number, shape: number, scale: number): number {
  if (x <= 0) { return 0; }
  const a = shape; const z = x / scale;
  if (z < a + 1) {
    let sum = 1 / a; let term = sum;
    for (let n = 1; n < 10000; n += 1) { term *= z / (a + n); sum += term; if (Math.abs(term) < Math.abs(sum) * 1e-15) { break; } }
    return Math.min(1, Math.max(0, sum * Math.exp(-z + a * Math.log(z) - lgamma(a))));
  }
  // continued fraction for Q(a,z)
  const tiny = 1e-300;
  let b = z + 1 - a; let c = 1 / tiny; let d = 1 / b; let h = d;
  for (let i = 1; i < 10000; i += 1) {
    const an = -i * (i - a); b += 2; d = an * d + b; if (Math.abs(d) < tiny) { d = tiny; }
    c = b + an / c; if (Math.abs(c) < tiny) { c = tiny; }
    d = 1 / d; const del = d * c; h *= del; if (Math.abs(del - 1) < 1e-15) { break; }
  }
  const q = Math.exp(-z + a * Math.log(z) - lgamma(a)) * h;
  return Math.min(1, Math.max(0, 1 - q));
}
/** P(Z > z), accurate far into the tail (Numerical Recipes erfc). */
function upperNormal(z: number): number {
  const a = Math.abs(z) / Math.SQRT2; const t = 1 / (1 + 0.5 * a);
  const r = t * Math.exp(-a * a - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return z >= 0 ? 0.5 * r : 1 - 0.5 * r;
}
function normalCdf(z: number): number { return 0.5 * (1 + erf(z / Math.SQRT2)); }
function erf(x: number): number {
  const sign = x < 0 ? -1 : 1; const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}
function normalPpf(p: number): number {
  if (p <= 0) { return -Infinity; } if (p >= 1) { return Infinity; }
  let lo = -10; let hi = 10;
  for (let i = 0; i < 80; i += 1) { const mid = (lo + hi) / 2; if (normalCdf(mid) < p) { lo = mid; } else { hi = mid; } }
  return (lo + hi) / 2;
}
function sigmoid(z: number): number { return z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)); }

// ---------- distribution fits ----------
type DistId = 'lognormal' | 'gamma' | 'weibull' | 'loglogistic' | 'normal' | 'powerlaw';
interface Fit { id: DistId; params: Record<string, number>; logLik: number; k: number; aic: number; cdf: (x: number) => number; logPdf: (x: number) => number; quantile: (p: number) => number; sample: (n: number, rng: () => number) => number[]; }

function fitLognormal(xs: readonly number[]): Fit {
  const logs = xs.map(Math.log); const n = logs.length; const mu = mean(logs);
  const sigma = Math.sqrt(Math.max(1e-12, logs.reduce((a, v) => a + (v - mu) ** 2, 0) / n));
  const logPdf = (x: number) => { const z = (Math.log(x) - mu) / sigma; return -Math.log(x) - Math.log(sigma) - 0.5 * Math.log(2 * Math.PI) - 0.5 * z * z; };
  const logLik = xs.reduce((a, x) => a + logPdf(x), 0);
  return { id: 'lognormal', params: { mu, sigma }, logLik, k: 2, aic: 4 - 2 * logLik,
    cdf: (x: number) => normalCdf((Math.log(x) - mu) / sigma), logPdf,
    quantile: (p: number) => Math.exp(mu + sigma * normalPpf(p)),
    sample: (n: number, rng: () => number) => Array.from({ length: n }, () => Math.exp(mu + sigma * normalPpf(Math.max(1e-9, Math.min(1 - 1e-9, rng()))))) };
}
function fitGamma(xs: readonly number[]): Fit {
  const n = xs.length; const meanX = mean(xs); const meanLog = mean(xs.map(Math.log));
  let k = 1;
  const k0 = (3 - skewness(xs)); if (k0 > 0.05) { k = k0; }
  for (let i = 0; i < 100; i += 1) {
    const f = Math.log(k) - digamma(k) - (Math.log(meanX) - meanLog);
    const fp = 1 / k - trigamma(k);
    const next = k - f / fp;
    if (!Number.isFinite(next) || next <= 0) { break; }
    if (Math.abs(next - k) < 1e-10) { k = next; break; }
    k = next;
  }
  const scale = meanX / k;
  const logPdf = (x: number) => (k - 1) * Math.log(x) - x / scale - k * Math.log(scale) - lgamma(k);
  const logLik = xs.reduce((a, x) => a + logPdf(x), 0);
  const quantile = (p: number) => {
    let lo = 1e-12; let hi = Math.max(meanX * 10, Math.max(...xs.slice(-Math.min(xs.length, 100)))) * 2;
    while (gammaCdf(hi, k, scale) < p) { hi *= 2; }
    for (let i = 0; i < 70; i += 1) { const mid = (lo + hi) / 2; if (gammaCdf(mid, k, scale) < p) { lo = mid; } else { hi = mid; } }
    return (lo + hi) / 2;
  };
  return { id: 'gamma', params: { shape: k, scale }, logLik, k: 2, aic: 4 - 2 * logLik,
    cdf: (x: number) => gammaCdf(x, k, scale), logPdf, quantile,
    sample: (n: number, rng: () => number) => sampleGamma(n, k, scale, rng) };
}
function sampleGamma(n: number, shape: number, scale: number, rng: () => number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i += 1) {
    let k = shape;
    if (k < 1) { k = shape + 1; }
    const d = k - 1 / 3; const c = 1 / Math.sqrt(9 * d);
    let value = 0;
    for (;;) {
      const u1 = Math.max(1e-12, rng()); const u2 = rng(); const r = Math.sqrt(-2 * Math.log(u1));
      const z = r * Math.cos(2 * Math.PI * u2);
      const v = (1 + c * z) ** 3;
      if (v <= 0) { continue; }
      const u = Math.max(1e-12, rng());
      if (u < 1 - 0.0331 * z ** 4 || Math.log(u) < 0.5 * z * z + d * (1 - v + Math.log(v))) { value = d * v; break; }
      // avoid unbounded loop but keep the normal draw; spare is intentionally local to this sample
    }
    if (shape < 1) { value *= Math.max(1e-12, rng()) ** (1 / shape); }
    out.push(value * scale);
  }
  return out;
}
function fitWeibull(xs: readonly number[]): Fit {
  const n = xs.length; const logXs = xs.map(Math.log); const sumLog = logXs.reduce((a, b) => a + b, 0);
  const profile = (lnK: number) => {
    const k = Math.exp(lnK);
    let maxTerm = -Infinity; const terms = logXs.map(v => k * v);
    for (const t of terms) { if (t > maxTerm) { maxTerm = t; } }
    let sumExp = 0; for (const t of terms) { sumExp += Math.exp(t - maxTerm); }
    const lnMeanPow = maxTerm + Math.log(sumExp / n);
    const lambda = Math.exp(lnMeanPow / k);
    return { ll: n * Math.log(k) - n * lnMeanPow + (k - 1) * sumLog - n, lambda };
  };
  let lo = Math.log(0.05); let hi = Math.log(50);
  const phi = (Math.sqrt(5) - 1) / 2;
  let c = hi - phi * (hi - lo); let d = lo + phi * (hi - lo);
  let fc = profile(c).ll; let fd = profile(d).ll;
  for (let i = 0; i < 50; i += 1) {
    if (fc > fd) { hi = d; d = c; fd = fc; c = hi - phi * (hi - lo); fc = profile(c).ll; }
    else { lo = c; c = d; fc = fd; d = lo + phi * (hi - lo); fd = profile(d).ll; }
  }
  const lnK = (lo + hi) / 2; const k = Math.exp(lnK); const { ll, lambda } = profile(lnK);
  const logPdf = (x: number) => Math.log(k) - Math.log(lambda) + (k - 1) * (Math.log(x) - Math.log(lambda)) - (x / lambda) ** k;
  const logLik = xs.reduce((a, x) => a + logPdf(x), 0);
  return { id: 'weibull', params: { shape: k, scale: lambda }, logLik, k: 2, aic: 4 - 2 * logLik,
    cdf: (x: number) => 1 - Math.exp(-((x / lambda) ** k)), logPdf,
    quantile: (p: number) => lambda * (-Math.log(Math.max(1e-12, 1 - p))) ** (1 / k),
    sample: (nCount: number, rng: () => number) => Array.from({ length: nCount }, () => lambda * (-Math.log(Math.max(1e-12, rng()))) ** (1 / k)) };
}
function fitLogLogistic(xs: readonly number[]): Fit {
  const n = xs.length; const ys = xs.map(Math.log);
  let mu = mean(ys); let s = Math.sqrt(Math.max(1e-12, mean(ys.map(y => (y - mu) ** 2)))) * Math.sqrt(3) / Math.PI;
  const logLikAt = (m: number, sc: number) => {
    let ll = 0;
    for (const y of ys) { const z = (y - m) / sc; const softplus = z > 0 ? z + Math.log1p(Math.exp(-z)) : Math.log1p(Math.exp(z)); ll += -Math.log(sc) + z - 2 * softplus - y; }
    return ll;
  };
  let ll = logLikAt(mu, s);
  for (let iter = 0; iter < 60; iter += 1) {
    let gMu = 0; let gS = 0; let hMuMu = 0; let hMuS = 0; let hSS = 0;
    for (const y of ys) {
      const z = (y - mu) / s; const p = sigmoid(z); const q = p * (1 - p); const g1 = 2 * p - 1;
      gMu += g1 / s; gS += (z * g1 - 1) / s;
      hMuMu += -2 * q / (s * s); hMuS += (-2 * q * z - g1) / (s * s); hSS += (1 - 2 * z * g1 - 2 * q * z * z) / (s * s);
    }
    const det = hMuMu * hSS - hMuS * hMuS;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-18) { break; }
    let dMu = -(hSS * gMu - hMuS * gS) / det; let dS = -(-hMuS * gMu + hMuMu * gS) / det;
    let step = 1; let accepted = false;
    for (let tries = 0; tries < 30; tries += 1) {
      const nm = mu + step * dMu; const ns = s + step * dS;
      if (ns > 1e-9) { const nll = logLikAt(nm, ns); if (nll >= ll - 1e-9) { mu = nm; s = ns; ll = nll; accepted = true; break; } }
      step *= 0.5;
    }
    if (!accepted || Math.abs(step * dMu) + Math.abs(step * dS) < 1e-9) { break; }
  }
  const logPdf = (x: number) => { const y = Math.log(x); const z = (y - mu) / s; const softplus = z > 0 ? z + Math.log1p(Math.exp(-z)) : Math.log1p(Math.exp(z)); return z - 2 * softplus - Math.log(s) - y; };
  return { id: 'loglogistic', params: { location: mu, scale: s }, logLik: logLikAt(mu, s), k: 2, aic: 4 - 2 * logLikAt(mu, s),
    cdf: (x: number) => sigmoid((Math.log(x) - mu) / s), logPdf,
    quantile: (p: number) => Math.exp(mu + s * Math.log(p / (1 - p))),
    sample: (nCount: number, rng: () => number) => Array.from({ length: nCount }, () => { const u = Math.max(1e-9, Math.min(1 - 1e-9, rng())); return Math.exp(mu + s * Math.log(u / (1 - u))); }) };
}
/**
 * Normal truncated to non-negative values. Searched as (a, log s): a = -mu / sigma is the truncation
 * point in standard units and sigma = s * max(1, a), which keeps the likelihood ridge searchable.
 */
function truncatedNormal([a, logScale]: number[]) {
  const sigma = Math.exp(logScale!) * Math.max(1, a!); const mu = -a! * sigma;
  const norm = upperNormal(a!);
  return { mu, sigma, cdf: (x: number) => (x <= 0 ? 0 : 1 - upperNormal((x - mu) / sigma) / norm) };
}
const NORMAL_LIMIT = 30;
function fitNormal(xs: readonly number[]): Fit {
  const n = xs.length; const sum = xs.reduce((a, x) => a + x, 0); const squares = xs.reduce((a, x) => a + x * x, 0);
  const logLikAt = ([a, logScale]: number[]) => {
    if (Math.abs(a!) > NORMAL_LIMIT) { return -Infinity; }
    const { mu, sigma } = truncatedNormal([a!, logScale!]);
    return -(squares - 2 * mu * sum + n * mu * mu) / (2 * sigma * sigma) - n * Math.log(sigma * Math.sqrt(2 * Math.PI) * upperNormal(a!));
  };
  const best = maximise(logLikAt, [0, Math.log(Math.sqrt(squares / n))], 1);
  const { mu, sigma, cdf } = truncatedNormal(best);
  const quantile = (p: number) => {
    let lo = 0; let hi = Math.max(1, mu) + 40 * sigma;
    for (let i = 0; i < 50; i += 1) { const mid = (lo + hi) / 2; if (cdf(mid) < p) { lo = mid; } else { hi = mid; } }
    return (lo + hi) / 2;
  };
  return { id: 'normal', params: { mu, sigma }, logLik: logLikAt(best), k: 2, aic: 4 - 2 * logLikAt(best), cdf,
    logPdf: (x: number) => -((x - mu) ** 2) / (2 * sigma * sigma) - Math.log(sigma * Math.sqrt(2 * Math.PI) * upperNormal(best[0]!)), quantile,
    sample: (count: number, rng: () => number) => Array.from({ length: count }, () => quantile(rng())) };
}
/** Power law (Pareto) over the whole sample, starting at its smallest value. */
function powerLaw(alpha: number, xmin: number) {
  return {
    cdf: (x: number) => (x <= xmin ? 0 : 1 - (x / xmin) ** (1 - alpha)),
    quantile: (p: number) => xmin * (1 - p) ** (-1 / (alpha - 1)),
  };
}
function fitPowerLaw(xs: readonly number[]): Fit {
  const xmin = xs[0]!;
  const alpha = 1 + xs.length / xs.reduce((a, x) => a + Math.log(x / xmin), 0);
  const logPdf = (x: number) => Math.log((alpha - 1) / xmin) - alpha * Math.log(x / xmin);
  const logLik = xs.reduce((a, x) => a + logPdf(x), 0);
  const { cdf, quantile } = powerLaw(alpha, xmin);
  return { id: 'powerlaw', params: { alpha, xmin }, logLik, k: 1, aic: 2 - 2 * logLik, cdf, logPdf, quantile,
    sample: (count: number, rng: () => number) => Array.from({ length: count }, () => quantile(rng())) };
}
const FITTERS: Record<DistId, (xs: readonly number[]) => Fit> = { lognormal: fitLognormal, gamma: fitGamma, weibull: fitWeibull, loglogistic: fitLogLogistic, normal: fitNormal, powerlaw: fitPowerLaw };
const DIST_IDS: readonly DistId[] = ['lognormal', 'gamma', 'weibull', 'loglogistic', 'normal', 'powerlaw'];

// ---------- fit test: Kolmogorov-Smirnov D with a parametric bootstrap p-value ----------
// Durations are recorded with Math.round, so a recorded k stands for [k - 0.5, k + 0.5) and a
// recorded zero is excluded: rounded data are fitted and tested on the distribution truncated at 0.5.
type Grouped = Array<{ x: number; count: number }>;
function grouped(xsSorted: readonly number[]): Grouped {
  const out: Grouped = [];
  for (const x of xsSorted) {
    const last = out[out.length - 1];
    if (last && last.x === x) { last.count += 1; } else { out.push({ x, count: 1 }); }
  }
  return out;
}
/** Maximise f over a parameter vector by compass search; deterministic. */
function maximise(f: (p: number[]) => number, start: number[], firstStep = 0.5): number[] {
  let p = start; let value = f(p); let step = firstStep;
  while (step > 1e-4) {
    let moved = false;
    for (let i = 0; i < p.length; i += 1) {
      for (const dir of [1, -1]) {
        const q = [...p]; q[i] = q[i]! + dir * step; const v = f(q);
        if (Number.isFinite(v) && v > value) { p = q; value = v; moved = true; }
      }
    }
    if (!moved) { step /= 2; }
  }
  return p;
}
const PARAM_NAMES: Record<Exclude<DistId, 'normal' | 'powerlaw'>, [string, string]> = { lognormal: ['mu', 'sigma'], gamma: ['shape', 'scale'], weibull: ['shape', 'scale'], loglogistic: ['location', 'scale'] };
/** CDF for a parameter pair; positive parameters are searched on the log scale. */
function cdfOf(id: Exclude<DistId, 'normal' | 'powerlaw'>, [a, b]: number[]): (x: number) => number {
  switch (id) {
    case 'lognormal': return x => upperNormal(-(Math.log(x) - a!) / Math.exp(b!));
    case 'gamma': return x => gammaCdf(x, Math.exp(a!), Math.exp(b!));
    case 'weibull': return x => -Math.expm1(-((x / Math.exp(b!)) ** Math.exp(a!)));
    case 'loglogistic': return x => sigmoid((Math.log(x) - a!) / Math.exp(b!));
  }
}
interface Fitted { params: Record<string, number>; cdf: (x: number) => number; quantile: (p: number) => number; sample: (n: number, rng: () => number) => number[]; }
function roundedLogLik(groups: Grouped, n: number, cdf: (x: number) => number): number {
  let ll = -n * Math.log(Math.max(1e-300, 1 - cdf(0.5)));
  for (const { x, count } of groups) { ll += count * Math.log(Math.max(1e-300, cdf(x + 0.5) - cdf(x - 0.5))); }
  return ll;
}
/** Fitted object for rounded data from an untruncated CDF: conditions on x > 0.5 and samples whole minutes. */
function roundedFit(params: Record<string, number>, cdf: (x: number) => number): Fitted {
  const below = cdf(0.5);
  const truncated = (x: number) => Math.max(0, (cdf(x) - below) / (1 - below));
  const quantile = (p: number) => {
    let lo = Math.log(0.5); let hi = Math.log(1e12);
    for (let i = 0; i < 50; i += 1) { const mid = (lo + hi) / 2; if (truncated(Math.exp(mid)) < p) { lo = mid; } else { hi = mid; } }
    return Math.exp((lo + hi) / 2);
  };
  const table: number[] = [];
  const sample = (count: number, rng: () => number) => Array.from({ length: count }, () => {
    const u = rng();
    while (table.length === 0 || (table[table.length - 1]! <= u && table.length < 100000)) { table.push(truncated(table.length + 1.5)); }
    if (table[table.length - 1]! <= u) { return Math.round(quantile(u)); }
    let lo = 0; let hi = table.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (table[mid]! <= u) { lo = mid + 1; } else { hi = mid; } }
    return lo + 1;
  });
  return { params, cdf: truncated, quantile, sample };
}
function fitTo(xsSorted: readonly number[], id: DistId, rounded: boolean): Fitted {
  const closed = FITTERS[id](xsSorted);
  if (!rounded) { return closed; }
  if (id === 'normal') {
    const groups = grouped(xsSorted);
    const best = maximise(p => (Math.abs(p[0]!) > NORMAL_LIMIT ? -Infinity : roundedLogLik(groups, xsSorted.length, truncatedNormal(p).cdf)),
      [-closed.params.mu! / closed.params.sigma!, Math.log(closed.params.sigma! / Math.max(1, -closed.params.mu! / closed.params.sigma!))]);
    const { mu, sigma, cdf } = truncatedNormal(best);
    return roundedFit({ mu, sigma }, cdf);
  }
  if (id === 'powerlaw') {
    const groups = grouped(xsSorted);
    const [logExcess] = maximise(([v]) => roundedLogLik(groups, xsSorted.length, powerLaw(1 + Math.exp(v!), 0.5).cdf), [Math.log(0.5)]);
    const alpha = 1 + Math.exp(logExcess!);
    return roundedFit({ alpha, xmin: 0.5 }, powerLaw(alpha, 0.5).cdf);
  }
  const [first, second] = PARAM_NAMES[id];
  const toSearch = (name: string, v: number) => (name === 'mu' || name === 'location' ? v : Math.log(v));
  const fromSearch = (name: string, v: number) => (name === 'mu' || name === 'location' ? v : Math.exp(v));
  const groups = grouped(xsSorted);
  const logLik = (p: number[]) => {
    const cdf = cdfOf(id, p); const below = cdf(0.5);
    let ll = -xsSorted.length * Math.log(Math.max(1e-300, 1 - below));
    let previous = below; let previousEdge = 0.5;
    for (const { x, count } of groups) {
      const low = x - 0.5 === previousEdge ? previous : cdf(x - 0.5);
      previous = cdf(x + 0.5); previousEdge = x + 0.5;
      ll += count * Math.log(Math.max(1e-300, previous - low));
    }
    return ll;
  };
  const best = maximise(logLik, [toSearch(first, closed.params[first]!), toSearch(second, closed.params[second]!)]);
  const cdf = cdfOf(id, best); const below = cdf(0.5);
  const truncated = (x: number) => Math.max(0, (cdf(x) - below) / (1 - below));
  const quantile = (p: number) => {
    const target = below + p * (1 - below); let lo = Math.log(0.5); let hi = Math.log(1e7);
    for (let i = 0; i < 40; i += 1) { const mid = (lo + hi) / 2; if (cdf(Math.exp(mid)) < target) { lo = mid; } else { hi = mid; } }
    return Math.exp((lo + hi) / 2);
  };
  const params = { [first]: fromSearch(first, best[0]!), [second]: fromSearch(second, best[1]!) };
  // Inverse-CDF sampling against a table of CDF values at the rounding edges.
  const table: number[] = [];
  const sample = (n: number, rng: () => number) => Array.from({ length: n }, () => {
    const u = rng();
    while (table.length === 0 || (table[table.length - 1]! <= u && table.length < 100000)) { table.push(truncated(table.length + 1.5)); }
    let lo = 0; let hi = table.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (table[mid]! <= u) { lo = mid + 1; } else { hi = mid; } }
    return lo + 1;
  });
  return { params, cdf: truncated, quantile, sample };
}
function kolmogorovSmirnovD(xsSorted: readonly number[], cdf: (x: number) => number, rounded: boolean): number {
  const n = xsSorted.length; const h = rounded ? 0.5 : 0;
  let d = 0; let seen = 0;
  for (const { x, count } of grouped(xsSorted)) {
    d = Math.max(d, Math.abs(cdf(x - h) - seen / n), Math.abs(cdf(x + h) - (seen + count) / n));
    seen += count;
  }
  return d;
}
function ksTest(xsInput: readonly number[], id: DistId, rounded: boolean, B: number, seed: number) {
  const xs = sorted(xsInput); const fit = fitTo(xs, id, rounded);
  const d = kolmogorovSmirnovD(xs, fit.cdf, rounded);
  const rng = mulberry32(seed);
  let exceed = 0;
  for (let b = 0; b < B; b += 1) {
    const sample = sorted(fit.sample(xs.length, rng));
    if (kolmogorovSmirnovD(sample, fitTo(sample, id, rounded).cdf, rounded) >= d) { exceed += 1; }
  }
  return { fit, d, p: (1 + exceed) / (B + 1) };
}

// ---------- upper tail: power law and lognormal on the same rows ----------
// Clauset, Shalizi & Newman (2009): the tail starts at the value that minimises the power-law KS D,
// and the bootstrap repeats that choice.
const MIN_TAIL = 50;
function fitPowerTail(xsSorted: readonly number[], rounded: boolean) {
  const n = xsSorted.length; const h = rounded ? 0.5 : 0;
  const suffix = new Array<number>(n + 1).fill(0);
  for (let i = n - 1; i >= 0; i -= 1) { suffix[i] = suffix[i + 1]! + Math.log(xsSorted[i]!); }
  let best = { d: Infinity, xmin: 0, alpha: 0, start: 0 };
  for (let s = 0; s <= n - MIN_TAIL; s += 1) {
    const xmin = xsSorted[s]!;
    // The rounded-data estimator is an approximation that needs a threshold of at least 6.
    if ((s > 0 && xsSorted[s - 1] === xmin) || (rounded && xmin < 6)) { continue; }
    const m = n - s;
    const alpha = 1 + m / (suffix[s]! - m * Math.log(xmin - h));
    const cdf = (x: number) => 1 - (Math.max(x, xmin - h) / (xmin - h)) ** (1 - alpha);
    let d = 0;
    for (let i = s; i < n && d < best.d;) {
      let j = i + 1; while (j < n && xsSorted[j] === xsSorted[i]) { j += 1; }
      d = Math.max(d, Math.abs(cdf(xsSorted[i]! - h) - (i - s) / m), Math.abs(cdf(xsSorted[i]! + h) - (j - s) / m));
      i = j;
    }
    if (d < best.d) { best = { d, xmin, alpha, start: s }; }
  }
  return best;
}
function tailTests(xsInput: readonly number[], rounded: boolean, B: number, seed: number) {
  const xs = sorted(xsInput); const h = rounded ? 0.5 : 0;
  const power = fitPowerTail(xs, rounded);
  const body = xs.slice(0, power.start); const tail = xs.slice(power.start);
  const threshold = power.xmin - h;
  let rng = mulberry32(seed);
  let exceed = 0;
  for (let b = 0; b < B; b += 1) {
    const sample = sorted(Array.from({ length: xs.length }, () => {
      if (rng() < body.length / xs.length) { return body[Math.floor(rng() * body.length)]!; }
      const x = threshold * Math.max(1e-12, rng()) ** (-1 / (power.alpha - 1));
      return rounded ? Math.round(x) : x;
    }));
    if (fitPowerTail(sample, rounded).d >= power.d) { exceed += 1; }
  }

  // Lognormal conditional on exceeding the same threshold.
  const fitLognormalTail = (values: readonly number[]) => {
    const groups = grouped(values);
    const logLik = ([mu, logSigma]: number[]) => {
      if (mu! < -30 || logSigma! < -3 || logSigma! > 2.5) { return -Infinity; }
      const sigma = Math.exp(logSigma!);
      const above = (x: number) => upperNormal((Math.log(x) - mu!) / sigma);
      const norm = above(threshold);
      if (norm < 1e-200) { return -Infinity; }
      let ll = -values.length * Math.log(norm);
      for (const { x, count } of groups) {
        ll += count * (rounded
          ? Math.log(Math.max(1e-300, above(x - h) - above(x + h)))
          : -((Math.log(x) - mu!) ** 2) / (2 * sigma * sigma) - Math.log(x * sigma * Math.sqrt(2 * Math.PI)));
      }
      return ll;
    };
    const [mu, logSigma] = maximise(logLik, [Math.log(threshold), 0], 1);
    const sigma = Math.exp(logSigma!);
    const above = (x: number) => upperNormal((Math.log(x) - mu!) / sigma);
    return { mu: mu!, sigma, above, cdf: (x: number) => 1 - above(Math.max(x, threshold)) / above(threshold) };
  };
  const lognormal = fitLognormalTail(tail);
  const lognormalD = kolmogorovSmirnovD(tail, lognormal.cdf, rounded);
  rng = mulberry32(seed + 1);
  let lognormalExceed = 0;
  const norm = lognormal.above(threshold);
  for (let b = 0; b < B; b += 1) {
    const sample = sorted(Array.from({ length: tail.length }, () => {
      const target = norm * Math.max(1e-12, rng()); let lo = Math.log(threshold); let hi = lo + 30;
      for (let i = 0; i < 40; i += 1) { const mid = (lo + hi) / 2; if (lognormal.above(Math.exp(mid)) > target) { lo = mid; } else { hi = mid; } }
      return rounded ? Math.round(Math.exp(lo)) : Math.exp(lo);
    }));
    if (kolmogorovSmirnovD(sample, fitLognormalTail(sample).cdf, rounded) >= lognormalD) { lognormalExceed += 1; }
  }
  return {
    starts_at: power.xmin, rows: tail.length, share_of_rows: tail.length / xs.length,
    power_law: { alpha: power.alpha, kolmogorov_smirnov_d: power.d, p_value: (1 + exceed) / (B + 1) },
    lognormal: { mu: lognormal.mu, sigma: lognormal.sigma, kolmogorov_smirnov_d: lognormalD, p_value: (1 + lognormalExceed) / (B + 1) },
  };
}

interface MetricAnalysis {
  input: readonly number[]; fits: Record<string, { params: Record<string, number>; kolmogorov_smirnov_d: number; p_value: number }>;
  byModel: Record<string, unknown>; tail: ReturnType<typeof tailTests>; lognormal: Fitted;
  skew: ReturnType<typeof skewnessBootstrap>;
}
function analyzePositive(xs: readonly number[], rounded: boolean, seedBase: number, strata: Map<string, number[]>): MetricAnalysis {
  const fits: MetricAnalysis['fits'] = {};
  let lognormal: Fitted | undefined;
  for (let i = 0; i < DIST_IDS.length; i += 1) {
    const id = DIST_IDS[i]!;
    const { fit, d, p } = ksTest(xs, id, rounded, BOOTSTRAP_B, seedBase + i * 100000);
    if (id === 'lognormal') { lognormal = fit; }
    fits[id] = { params: fit.params, kolmogorov_smirnov_d: d, p_value: p };
  }
  const byModel: Record<string, unknown> = {};
  for (const [name, values] of [...strata.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
    if (values.length < 120) { continue; }
    const ss = sorted(values);
    const strataFits: Record<string, unknown> = {};
    for (let i = 0; i < DIST_IDS.length; i += 1) {
      const id = DIST_IDS[i]!;
      const { d, p } = ksTest(values, id, rounded, STRATA_BOOTSTRAP_B, seedBase + 900000 + i * 100000 + Object.keys(byModel).length);
      strataFits[id] = { kolmogorov_smirnov_d: d, p_value: p };
    }
    byModel[name] = { n: values.length, median: quantileSorted(ss, 0.5), p90: quantileSorted(ss, 0.9), p99: quantileSorted(ss, 0.99), skewness: skewness(values), fits: strataFits };
  }
  return { input: xs, fits, byModel, tail: tailTests(xs, rounded, TAIL_BOOTSTRAP_B, seedBase + 500000), lognormal: lognormal!, skew: skewnessBootstrap(xs, 500, seedBase + 800000) };
}

// ---------- figures ----------
/** Histogram of logs, cumulative share and QQ, in that order, each against the fitted lognormal. */
function figureSvg(values: readonly number[], fit: Fitted, rounded: boolean, unit: string, edges: readonly number[], narrow: boolean): string {
  const xs = sorted(values); const n = xs.length; const h = rounded ? 0.5 : 0;
  const W = 240; const H = 190; const panelW = W + 60; const panelH = H + 82;
  const width = narrow ? panelW : panelW * 3; const height = narrow ? panelH * 3 : panelH;
  const lo = edges[0]!; const hi = edges[edges.length - 1]!;
  const px = (v: number) => (Math.log(Math.min(hi, Math.max(lo, v)) / lo) / Math.log(hi / lo)) * W;
  const num = (v: number) => v.toFixed(1);
  const label = (v: number) => (v >= 1 ? String(Math.round(v)) : String(Number(v.toPrecision(1))));
  const ticks = (rounded ? [1, 4, 16, 64, 256] : [0.01, 0.1, 1, 10, 100]).filter(t => t >= lo && t <= hi);
  const text = (x: number, y: number, s: string, anchor = 'middle', extra = '') => `<text x="${num(x)}" y="${num(y)}" text-anchor="${anchor}"${extra}>${s}</text>`;
  const frame = (index: number, title: string, xTitle: string, yTicks: Array<[number, string]>, body: string) => {
    const ox = narrow ? 48 : index * panelW + 48; const oy = (narrow ? index * panelH : 0) + 30;
    return `<g transform="translate(${ox} ${oy})">${text(0, -12, title, 'start', ' font-weight="650"')}`
      + yTicks.map(([y, s]) => `<line x1="0" x2="${W}" y1="${num(y)}" y2="${num(y)}" stroke="#dde1d9"/>${text(-6, y + 4, s, 'end')}`).join('')
      + ticks.map(t => text(px(t), H + 16, label(t))).join('')
      + `<line x1="0" x2="${W}" y1="${H}" y2="${H}" stroke="#252b2a"/>${text(W / 2, H + 34, xTitle)}${body}</g>`;
  };
  // Histogram: bar area is the share of rows; height is share per unit of ln(x).
  const bars = edges.slice(0, -1).map((a, i) => {
    const b = edges[i + 1]!;
    const count = xs.filter(x => x >= a && (x < b || i === edges.length - 2)).length;
    return { a, b, observed: count / n / Math.log(b / a), fitted: (fit.cdf(b) - fit.cdf(a)) / Math.log(b / a) };
  });
  const top = Math.max(...bars.map(b => Math.max(b.observed, b.fitted))) * 1.08;
  const hy = (v: number) => H - (v / top) * H;
  const histogram = bars.map(b => `<rect x="${num(px(b.a) + 0.5)}" y="${num(hy(b.observed))}" width="${num(px(b.b) - px(b.a) - 1)}" height="${num(H - hy(b.observed))}" fill="#b9c2b4"/>`).join('')
    + `<polyline fill="none" stroke="#8d3925" stroke-width="2" points="${bars.map(b => `${num(px(Math.sqrt(b.a * b.b)))},${num(hy(b.fitted))}`).join(' ')}"/>`;
  const cy = (v: number) => H - v * H;
  let seen = 0; let step = `M${num(px(lo))} ${num(cy(0))}`;
  for (const { x, count } of grouped(xs)) { step += `H${num(px(x + h))}`; seen += count; step += `V${num(cy(seen / n))}`; }
  const curve = Array.from({ length: 121 }, (_, i) => lo * (hi / lo) ** (i / 120)).map(v => `${num(px(v))},${num(cy(fit.cdf(v)))}`).join(' ');
  const cumulative = `<path d="${step}H${W}" fill="none" stroke="#252b2a" stroke-width="1.5"/><polyline fill="none" stroke="#8d3925" stroke-width="2" points="${curve}"/>`;
  const qy = (v: number) => H - (px(v) / W) * H;
  const probabilities = [...Array.from({ length: 99 }, (_, i) => (i + 1) / 100), 0.995, 0.999];
  const qq = `<line x1="0" y1="${H}" x2="${W}" y2="0" stroke="#8d3925" stroke-width="2"/>`
    + probabilities.map(p => `<circle cx="${num(px(fit.quantile(p)))}" cy="${num(qy(quantileSorted(xs, p)))}" r="2.4" fill="none" stroke="#252b2a"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="system-ui,sans-serif" font-size="13" fill="#252b2a">`
    + `<rect width="100%" height="100%" fill="#faf8f3"/>`
    + frame(0, '1. Histogram (log scale)', unit, [0, 0.5, 1].map(f => [H - f * H / 1.08, ''] as [number, string]), histogram)
    + frame(1, '2. Share at or below', unit, [0, 0.25, 0.5, 0.75, 1].map(f => [cy(f), `${f * 100}%`] as [number, string]), cumulative)
    + frame(2, '3. QQ: data against lognormal', `fitted quantile, ${unit}`, ticks.map(t => [qy(t), label(t)] as [number, string]), qq)
    + `</svg>\n`;
}

// ---------- resampled sums & out-of-time intervals ----------
function resampleSums(values: readonly number[], groups: ReadonlyMap<string, number[]>, B: number, seed: number) {
  const n = values.length;
  const groupList = [...groups.values()].filter(g => g.length > 0);
  if (n === 0) {
    return {
      n_measurements: 0, n_mission_groups: groupList.length, B, observed_total: null,
      sum_of_means_estimate: null, sum_of_medians_estimate: null, sum_of_lognormal_modes_estimate: null,
      independent_resample: null, cluster_resample_by_mission: null, observed_total_relative_to: null,
    };
  }
  const s = sorted(values);
  const total = values.reduce((a, b) => a + b, 0); const meanSum = mean(values) * n; const medianSum = quantileSorted(s, 0.5) * n;
  const logs = values.map(Math.log); const mu = mean(logs); const sd = Math.sqrt(mean(logs.map(v => (v - mu) ** 2)));
  const modeSum = Math.exp(mu - sd * sd) * n;
  const rng = mulberry32(seed);
  const independent: number[] = [];
  for (let b = 0; b < B; b += 1) { let sum = 0; for (let i = 0; i < n; i += 1) { sum += values[Math.floor(rng() * n)]!; } independent.push(sum); }
  const cluster: number[] = [];
  for (let b = 0; b < B; b += 1) {
    let sum = 0;
    for (let i = 0; i < groupList.length; i += 1) { const g = groupList[Math.floor(rng() * groupList.length)]!; for (const v of g) { sum += v; } }
    cluster.push(sum);
  }
  const summary = (arr: number[]) => { const ss = sorted(arr); return { p5: quantileSorted(ss, 0.05), p50: quantileSorted(ss, 0.5), p95: quantileSorted(ss, 0.95), mean: mean(arr), sd: Math.sqrt(mean(arr.map(v => (v - mean(arr)) ** 2))) }; };
  const probBelow = (arr: number[], threshold: number) => arr.filter(v => v <= threshold).length / arr.length;
  const ind = summary(independent); const clu = summary(cluster);
  return {
    n_measurements: n, n_mission_groups: groupList.length, B, observed_total: total,
    sum_of_means_estimate: meanSum, sum_of_medians_estimate: medianSum, sum_of_lognormal_modes_estimate: modeSum,
    independent_resample: { ...ind, prob_at_or_below_median_sum: probBelow(independent, medianSum), prob_at_or_below_mode_sum: probBelow(independent, modeSum), prob_at_or_below_mean_sum: probBelow(independent, meanSum) },
    cluster_resample_by_mission: { ...clu, variance_ratio_to_independent: clu.sd ** 2 / ind.sd ** 2 },
    observed_total_relative_to: { mean_sum: total / meanSum, median_sum: total / medianSum, mode_sum: total / modeSum },
  };
}

function outOfTime(rowsAgeOrdered: readonly Row[], key: 'duration' | 'cost', warmup: number) {
  const metricRows = rowsAgeOrdered.filter(r => {
    const value = key === 'duration' ? r.duration_minutes : r.cost_usd;
    return value !== null && value > 0;
  });
  const datedRows = metricRows.filter(r => r.date !== null && r.date !== '');
  const undated = metricRows.length - datedRows.length;
  const byDate = new Map<string, number[]>();
  for (const r of datedRows) {
    const value = key === 'duration' ? r.duration_minutes! : r.cost_usd!;
    const date = r.date!;
    const values = byDate.get(date) ?? [];
    values.push(value);
    byDate.set(date, values);
  }
  const dates = [...byDate.keys()].sort();
  const n = datedRows.length;
  if (n === 0) {
    return {
      nominal_coverage: 0.9, method: 'expanding-window empirical p5-p95 interval from strictly earlier dates; same-date measurements scored together',
      warmup_measurements: 0, test_start_date: null, test_measurements: 0, coverage: null,
      coverage_by_time_quartile: [null, null, null, null], median_interval_width: null,
      undated_measurements_excluded: undated, dated_measurements: 0, distinct_dates: 0,
      holdout_70_30: { train_dates: 0, test_dates: 0, train_measurements: 0, test_measurements: 0, lower: null, upper: null, coverage: null },
    };
  }
  // Score a whole date only after enough earlier-date measurements are available.
  const testStart = Math.max(warmup, Math.floor(n * 0.3), 50);
  let covered = 0;
  const scoredDates: Array<{ values: number[]; hits: number; width: number }> = [];
  let testStartDate: string | null = null;
  const prior: number[] = [];
  for (const date of dates) {
    const values = byDate.get(date)!;
    if (prior.length >= testStart) {
      if (testStartDate === null) { testStartDate = date; }
      const ps = sorted(prior);
      const lo = quantileSorted(ps, 0.05);
      const hi = quantileSorted(ps, 0.95);
      let hits = 0;
      for (const v of values) { if (v >= lo && v <= hi) { hits += 1; } }
      covered += hits;
      scoredDates.push({ values, hits, width: hi - lo });
    }
    // Add the complete date only after all of its measurements were scored.
    prior.push(...values);
  }
  const testN = scoredDates.reduce((sum, entry) => sum + entry.values.length, 0);
  const hitsByQuarter = [0, 0, 0, 0];
  const countsByQuarter = [0, 0, 0, 0];
  const widths: number[] = [];
  for (let i = 0; i < scoredDates.length; i += 1) {
    const entry = scoredDates[i]!;
    const q = Math.min(3, Math.floor((i / Math.max(1, scoredDates.length)) * 4));
    countsByQuarter[q]! += entry.values.length;
    hitsByQuarter[q]! += entry.hits;
    for (let j = 0; j < entry.values.length; j += 1) { widths.push(entry.width); }
  }
  // The holdout split is by distinct dates, never by individual rows.
  const split = Math.floor(dates.length * 0.7);
  const trainDates = dates.slice(0, split);
  const testDates = dates.slice(split);
  const train = trainDates.flatMap(date => byDate.get(date)!);
  const test = testDates.flatMap(date => byDate.get(date)!);
  const holdout = train.length > 0 && test.length > 0
    ? (() => {
        const ps = sorted(train);
        const lo = quantileSorted(ps, 0.05);
        const hi = quantileSorted(ps, 0.95);
        const splitCovered = test.filter(v => v >= lo && v <= hi).length;
        return { train_dates: trainDates.length, test_dates: testDates.length, train_measurements: train.length, test_measurements: test.length, lower: lo, upper: hi, coverage: splitCovered / test.length };
      })()
    : { train_dates: trainDates.length, test_dates: testDates.length, train_measurements: train.length, test_measurements: test.length, lower: null, upper: null, coverage: null };
  return {
    nominal_coverage: 0.9, method: 'expanding-window empirical p5-p95 interval from strictly earlier dates; same-date measurements scored together',
    warmup_measurements: testStart, test_start_date: testStartDate, test_measurements: testN, coverage: testN > 0 ? covered / testN : null,
    coverage_by_time_quartile: countsByQuarter.map((c, i) => c ? hitsByQuarter[i]! / c : null),
    median_interval_width: widths.length > 0 ? quantileSorted(sorted(widths), 0.5) : null,
    undated_measurements_excluded: undated, dated_measurements: n, distinct_dates: dates.length,
    holdout_70_30: holdout,
  };
}

// ---------- mission totals ----------
function missionTotals(rows: readonly Row[], key: 'duration' | 'cost') {
  const groups = new Map<string, number[]>();
  for (const r of rows) {
    const v = key === 'duration' ? r.duration_minutes : r.cost_usd;
    if (v === null) { continue; }
    if (key === 'cost' && v <= 0) { continue; }
    if (key === 'duration' && v < 0) { continue; }
    const id = `${r.repo}\u001f${r.mission}`;
    const list = groups.get(id) ?? []; list.push(v); groups.set(id, list);
  }
  const totals = [...groups.values()].map(v => v.reduce((a, b) => a + b, 0));
  const s = sorted(totals);
  if (totals.length === 0) {
    return { n_missions: 0, min: null, p25: null, median: null, mean: null, p75: null, p90: null, p95: null, p99: null, max: null, skewness: null, total: null, group_sizes: summarize([]) };
  }
  return { n_missions: totals.length, min: s[0] ?? 0, p25: quantileSorted(s, 0.25), median: quantileSorted(s, 0.5), mean: mean(totals), p75: quantileSorted(s, 0.75), p90: quantileSorted(s, 0.9), p95: quantileSorted(s, 0.95), p99: quantileSorted(s, 0.99), max: s[s.length - 1] ?? 0, skewness: skewness(totals), total: totals.reduce((a, b) => a + b, 0), group_sizes: summarize([...groups.values()].map(v => v.length)) };
}

// ---------- size predictions ----------
interface SizeRow { repo: string; predicted: 'Small' | 'Medium' | 'Large'; nel: number; }
const SIZE_BUCKETS = ['Small', 'Medium', 'Large'] as const;
// ADR 0047 bucket limits in Net Engineering Lines.
const sizeRank = (nel: number) => (nel <= 80 ? 0 : (nel <= 235 ? 1 : 2));
function sizeTable(rows: readonly SizeRow[]) {
  const share = (test: (r: SizeRow) => boolean) => rows.filter(test).length / rows.length;
  return {
    missions: rows.length,
    share_larger_than_predicted: share(r => sizeRank(r.nel) > SIZE_BUCKETS.indexOf(r.predicted)),
    share_as_predicted: share(r => sizeRank(r.nel) === SIZE_BUCKETS.indexOf(r.predicted)),
    share_smaller_than_predicted: share(r => sizeRank(r.nel) < SIZE_BUCKETS.indexOf(r.predicted)),
    by_predicted: SIZE_BUCKETS.map(bucket => {
      const inBucket = rows.filter(r => r.predicted === bucket);
      return { predicted: bucket, missions: inBucket.length, median_actual_nel: quantileSorted(sorted(inBucket.map(r => r.nel)), 0.5),
        actual: SIZE_BUCKETS.map((_, rank) => inBucket.filter(r => sizeRank(r.nel) === rank).length) };
    }),
  };
}
/** The buckets were calibrated on Parallix's own repository: the one with the most prediction pairs. */
function mainRepository(rows: readonly SizeRow[]): SizeRow[] {
  const byRepo = new Map<string, SizeRow[]>();
  for (const r of rows) { const list = byRepo.get(r.repo) ?? []; list.push(r); byRepo.set(r.repo, list); }
  return [...byRepo.values()].sort((a, b) => b.length - a.length)[0] ?? [];
}

// Test runs in temporary repositories were recorded alongside real work.
const TEST_REPOSITORY = /^(?:task-\d+-fixture|parallix-(?:2492g|first-value))-[A-Za-z0-9]{6}$|^(?:e2e-probe|real-agent-smoke|wt-tst)$/;
// One Parallix mission was recorded under its linked-worktree directory name.
const repositoryName = (name: string) => (name === '.git-worktree' ? 'parallix' : name);

// ---------- main ----------
function parseArgs(argv: readonly string[]): { db: string; out: string } {
  const home = process.env.PARALLIX_HOME || path.join(os.homedir(), '.local', 'state', 'parallix');
  let db = path.join(home, 'parallix.db');
  let out = path.join('site', 'articles', 'agent-time-cost-distribution', 'data.json');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--db') { db = argv[++i]!; } else if (argv[i] === '--out') { out = argv[++i]!; } else { throw new Error(`unknown argument: ${argv[i]}`); }
  }
  return { db, out };
}

function main(): void {
  const { db, out } = parseArgs(process.argv.slice(2));
  const database = new DatabaseSync(db, { readOnly: true });
  const rowQuery = `
    SELECT u.id, u.date, u.repo, u.mission, u.stage, u.actor_key, u.provider, u.model,
           u.duration_minutes, u.cost_usd, u.run_id, m.status AS mission_status
    FROM usage_statistics u
    LEFT JOIN missions m ON m.id = u.mission AND m.repository_id = u.repo
    ORDER BY (u.date IS NULL) ASC, u.date ASC, u.id ASC`;
  const allRows = (database.prepare(rowQuery).all() as unknown as Row[])
    .filter(r => !TEST_REPOSITORY.test(r.repo)).map(r => ({ ...r, repo: repositoryName(r.repo) }));
  // Cost compares like with like: Claude's implementation work (execute, review response, recovery) in
  // missions where no other agent implemented. Other recorded costs are set to missing, not zero.
  const family = (r: Row) => r.actor_key.split('\x1f')[0];
  const implementing = (r: Row) => !['review', 'draft', 'default'].includes(r.stage ?? 'default');
  const missionKey = (r: Row) => `${r.repo}\u001f${r.mission}`;
  const otherImplementer = new Set(allRows.filter(r => implementing(r) && family(r) !== 'claude').map(missionKey));
  const costRow = (r: Row) => family(r) === 'claude' && implementing(r) && !otherImplementer.has(missionKey(r));
  const droppedCostRows = allRows.filter(r => !costRow(r) && r.cost_usd !== null && r.cost_usd > 0).length;
  const rows = allRows.map(r => (costRow(r) ? r : { ...r, cost_usd: null }));
  const totalTableRows = rows.length;
  const defaultRows = rows.filter(r => r.stage === 'default').length;
  const operationRows = database.prepare(`
    SELECT id, repository_id, mission_id, request_key, phase, generation, record_json
    FROM workflow_operations
    ORDER BY repository_id ASC, mission_id ASC, id ASC, request_key ASC`).all() as Array<{ id: string | null; repository_id: string; mission_id: string; request_key: string; phase: string; generation: number; record_json: string }>;
  const sizeRows = database.prepare(`
    SELECT repository_id AS repo, predicted_nel_bucket AS predicted, net_engineering_lines AS nel
    FROM missions
    WHERE status = 'done' AND predicted_nel_bucket IS NOT NULL AND net_engineering_lines IS NOT NULL`).all() as unknown as SizeRow[];
  const realSizeRows = sizeRows.filter(r => !TEST_REPOSITORY.test(r.repo)).map(r => ({ ...r, repo: repositoryName(r.repo) }));
  database.close();
  const latestOperation = new Map<string, { phase: string; stamp: string; generation: number; id: string; requestKey: string }>();
  for (const op of operationRows) {
    const key = `${op.repository_id}\u001f${op.mission_id}`;
    let stamp = '';
    try { const parsed = JSON.parse(op.record_json) as { updatedAt?: string }; stamp = parsed.updatedAt ?? ''; } catch { stamp = ''; }
    const current = latestOperation.get(key);
    const id = op.id ?? '';
    const requestKey = op.request_key ?? '';
    const later = !current
      || stamp > current.stamp
      || (stamp === current.stamp && (op.generation > current.generation
        || (op.generation === current.generation && (id > current.id || (id === current.id && requestKey > current.requestKey)))));
    if (later) {
      latestOperation.set(key, { phase: op.phase, stamp, generation: op.generation, id, requestKey });
    }
  }

  const durationPositiveRows = rows.filter(r => r.duration_minutes !== null && r.duration_minutes > 0);
  const costPositiveRows = rows.filter(r => r.cost_usd !== null && r.cost_usd > 0);
  const durationValues = durationPositiveRows.map(r => r.duration_minutes!);
  const costValues = costPositiveRows.map(r => r.cost_usd!);

  const agentFamily = (r: Row) => { const part = r.actor_key.split('\x1f')[0] || 'unknown'; return part; };
  const modelKey = (r: Row) => r.model && r.model !== 'mixed' && r.model !== 'custom' ? r.model : 'unattributed';
  const durationStrata = new Map<string, number[]>();
  for (const r of durationPositiveRows) { const k = agentFamily(r); const arr = durationStrata.get(k) ?? []; arr.push(r.duration_minutes!); durationStrata.set(k, arr); }
  const costStrata = new Map<string, number[]>();
  for (const r of costPositiveRows) { const k = modelKey(r); const arr = costStrata.get(k) ?? []; arr.push(r.cost_usd!); costStrata.set(k, arr); }

  const durationAnalysis = analyzePositive(durationValues, true, SEED + 1000, durationStrata);
  const costAnalysis = analyzePositive(costValues, false, SEED + 2000, costStrata);

  const missionGroups = (metric: 'duration' | 'cost') => {
    const map = new Map<string, number[]>();
    const source = metric === 'duration' ? durationPositiveRows : costPositiveRows;
    for (const r of source) {
      const id = `${r.repo}\u001f${r.mission}`; const v = metric === 'duration' ? r.duration_minutes! : r.cost_usd!;
      const list = map.get(id) ?? []; list.push(v); map.set(id, list);
    }
    return map;
  };
  const durationSortedRows = [...durationPositiveRows].sort(compareRowsByDateId);
  const costSortedRows = [...costPositiveRows].sort(compareRowsByDateId);

  const repoCount = new Set(rows.map(r => r.repo)).size;
  const missionCount = new Set(rows.map(r => `${r.repo}\u001f${r.mission}`)).size;
  const dates = rows.map(r => r.date).filter((d): d is string => typeof d === 'string' && d !== '').sort();
  const missingDateRows = rows.filter(r => r.date === null || r.date === '').length;
  const statusCounts: Record<string, number> = {};
  for (const r of rows) { const s = r.mission_status ?? 'no_current_mission_row'; statusCounts[s] = (statusCounts[s] ?? 0) + 1; }
  const durationMissing = rows.filter(r => r.duration_minutes === null).length;
  const durationZero = rows.filter(r => r.duration_minutes === 0).length;
  const costMissing = rows.filter(r => r.cost_usd === null).length;
  const costZero = rows.filter(r => r.cost_usd === 0).length;

  const stripFits = (a: MetricAnalysis) => ({ n: a.input.length, skewness_test: a.skew, fits: a.fits, tail: a.tail, strata: a.byModel });
  const durationStats = summarize(durationValues);
  const costStats = summarize(costValues);

  const result = {
    schema_version: 1,
    generated_by: 'scripts/agent-time-cost-distribution.ts',
    observational: true,
    units: { duration: 'minutes', cost: 'USD' },
    limitations: [
      'Observational analysis of recorded operator telemetry; not a controlled experiment and not a general claim about all agents or models.',
      'Stage duration is recorded in whole minutes (rounded per launch before accumulation), so the fits treat each value as a one-minute interval.',
      'Cost is analysed only for Claude implementation rows (execute, review response, recovery) in missions with no other implementer, with strictly positive recorded cost. All other costs are set to missing; recorded zero cost is unpriced, not free. Duration covers all agents and stages.',
      'A usage_statistics row is an accumulated agent-stage measurement keyed by repository, mission, stage and actor/model identity; repeated launches of the same identity sum into one row, so rows are not individual launches.',
      'The default stage is an unmapped-debt sentinel for imported measurements whose producer named no stage; all recorded rows are included in population coverage, and the default rows contribute only missing or zero metrics here.',
    ],
    method: {
      bootstrap_replicates_goodness_of_fit: BOOTSTRAP_B,
      bootstrap_replicates_strata: STRATA_BOOTSTRAP_B,
      bootstrap_replicates_tail: TAIL_BOOTSTRAP_B,
      sum_bootstrap_replicates: SUM_BOOTSTRAP_B,
      seed: SEED,
      goodness_of_fit: 'Kolmogorov–Smirnov D (largest empirical-versus-fitted CDF difference, both sides of each distinct value) with a parametric bootstrap p-value that refits every replicate; p = (1 + exceedances) / (B + 1). Reference: NIST/SEMATECH e-Handbook §1.3.5.16, https://www.itl.nist.gov/div898/handbook/eda/section3/eda35g.htm',
      rounded_durations: 'recorded minutes are Math.round values: fitted and tested as intervals [k - 0.5, k + 0.5) on distributions truncated at 0.5',
      upper_tail: 'Clauset, Shalizi & Newman (2009): tail start minimises the power-law D; lognormal conditional on the same start is tested the same way',
      missing_zero_rules: 'null is missing; recorded zero cost is unpriced and excluded from cost distribution and totals; zero duration is recorded zero and excluded from strictly positive log-scale fits',
    },
    population: {
      unit: 'accumulated agent-stage measurement (one recorded usage_statistics row keyed by repository, mission, stage and actor/model identity; repeated launches of the same identity sum into one row, not one row per launch)',
      definition: 'All recorded usage_statistics rows, including default-stage unmapped-debt sentinel rows; test runs in temporary repositories are excluded; no mission outcome, status or cancellation filter. Repeated launches with an identical identity accumulate into that measurement in Parallix, so the unit is a stage measurement, not an individual launch.',
      table_rows: totalTableRows, measurement_rows: rows.length, unmapped_default_stage_rows: defaultRows,
      repositories: repoCount, missions: missionCount,
      measurements_with_run_id: rows.filter(r => r.run_id !== null && r.run_id !== undefined).length,
      date_min: dates[0] ?? null, date_max: dates[dates.length - 1] ?? null, missing_date_rows: missingDateRows,
      mission_outcome_rows: statusCounts,
      workflow_phase_rows: rows.reduce<Record<string, number>>((acc, r) => {
        const phase = latestOperation.get(`${r.repo}\u001f${r.mission}`)?.phase ?? 'no_workflow_operation';
        acc[phase] = (acc[phase] ?? 0) + 1;
        return acc;
      }, {}),
      unfinished_or_unmatched_measurements: rows.filter(r => r.mission_status !== 'done').length,
      coverage: {
        duration: { total: rows.length, missing: durationMissing, zero: durationZero, positive_fit_n: durationValues.length },
        cost: { total: rows.length, scope: 'claude implementation rows in missions with no other implementer', priced_rows_out_of_scope: droppedCostRows, missing: costMissing, zero_unpriced: costZero, positive_priced_fit_n: costValues.length },
      },
    },
    duration: {
      summary: durationStats,
      tail_share: { top1pct: tailShare(durationValues, 0.01), top5pct: tailShare(durationValues, 0.05), top10pct: tailShare(durationValues, 0.10) },
      ...stripFits(durationAnalysis),
    },
    cost: {
      summary: costStats,
      tail_share: { top1pct: tailShare(costValues, 0.01), top5pct: tailShare(costValues, 0.05), top10pct: tailShare(costValues, 0.10) },
      ...stripFits(costAnalysis),
    },
    mission_totals_secondary: {
      duration: missionTotals(rows, 'duration'),
      cost_priced_only: { ...missionTotals(rows, 'cost'), missions_with_priced_cost: costPositiveRows.length ? new Set(costPositiveRows.map(r => `${r.repo}\u001f${r.mission}`)).size : 0 },
    },
    sums: {
      duration: resampleSums(durationValues, missionGroups('duration'), SUM_BOOTSTRAP_B, SEED + 3000),
      cost: resampleSums(costValues, missionGroups('cost'), SUM_BOOTSTRAP_B, SEED + 4000),
    },
    out_of_time: {
      duration: outOfTime(durationSortedRows, 'duration', 200),
      cost: outOfTime(costSortedRows, 'cost', 100),
    },
    size_predictions: { main_repository: sizeTable(mainRepository(realSizeRows)), all_repositories: sizeTable(realSizeRows) },
    book: {
      citation: 'Halkjelsvik, T., & Jørgensen, M. (2018). Time Predictions: Understanding and Avoiding Unrealism in Project Planning and Everyday Life. Simula SpringerBriefs on Computing 5. Springer. https://doi.org/10.1007/978-3-319-74953-2',
      read_scope: 'Full book read (chapters 1-8); arguments selected from the chapters on prediction uncertainty, aggregation, human bias and reference-class methods.',
      rating_scale: ['carries over', 'does not', 'not testable here'],
      arguments: [
        { section: '3.3', claim: 'Time prediction should be communicated as a distribution or pX/interval, and mode, median and mean serve different goals.', verdict: 'carries over', basis: 'Realized stage duration and cost are strongly right-skewed; quantiles and pX intervals expose a tail that a single value hides, and the sum test shows median/mode estimates and the mean optimize different totals.' },
        { section: '3.4', claim: 'Time usage distributions are right-skewed, bounded below by zero and have their extreme deviations on the right.', verdict: 'carries over', basis: 'Skewness is positive with a positive bootstrap interval for both metrics, a lognormal is not rejected for pooled duration (see duration.fits), the upper tail carries a large share of the total, and the same direction appears within every major agent/model stratum.' },
        { section: '3.5', claim: 'Summing most-likely or median values understates totals; dependence between parts widens totals.', verdict: 'carries over', basis: 'Resampled sums centre near the observed total and lie far above sums of medians and fitted modes; whole-mission cluster resampling has larger variance than independent resampling. Sum-of-means equalling the observed total is an arithmetic identity, not test evidence.' },
        { section: '4.5', claim: 'Selection of optimistic or favourable work can make overoptimism appear even without a general bias.', verdict: 'not testable here', basis: 'No ex ante estimates, bids or rejected proposals are recorded; all recorded rows are included regardless of mission outcome, but work never launched or recorded is invisible.' },
        { section: '2 (size)', claim: 'There is no general optimism bias; mainly large projects are underestimated.', verdict: 'does not', basis: 'Agent-drafted size buckets are exceeded far more often than undershot, also for Medium (see size_predictions). This concerns delivered size, not time or cost.' },
        { section: '4.1-4.4, 5.2-5.4', claim: 'Human optimism, anchoring, sequence and format effects bias time predictions.', verdict: 'not testable here', basis: 'No time or cost forecasts and no experimental manipulations are recorded, so anchoring, sequence and format effects cannot be separated.' },
        { section: '6.1', claim: 'People are overconfident in prediction intervals and insensitive to requested confidence levels.', verdict: 'not testable here', basis: 'No human or agent interval predictions or confidence statements are recorded in the telemetry.' },
        { section: '6.2.1 (duration)', claim: 'Historical reference-class data can calibrate prediction intervals for later similar tasks.', verdict: 'carries over', basis: 'Empirical p5-p95 intervals built strictly from earlier dates cover later-date duration measurements near the nominal 90% rate; same-date measurements are scored together (see out_of_time.duration).' },
        { section: '6.2.1 (cost)', claim: 'The same historical interval calibration remains reliable for later-date cost measurements.', verdict: 'does not', basis: 'The earlier-date p5-p95 interval undercovers later-date cost measurements relative to the nominal 90% rate and coverage varies by time quartile (see out_of_time.cost).' },
        { section: '7.4, 8', claim: 'Simple models built on local historical data are usually safer than complex or general formal models.', verdict: 'not testable here', basis: 'No competing forecast models are compared on prediction accuracy; the fit study only shows how well two-parameter outcome distributions describe the data, not that a simple local forecasting model beats a complex one.' },
      ],
    },
  };

  fs.mkdirSync(path.join(path.dirname(out), 'assets'), { recursive: true });
  // Duration bins end on half-minutes so that every recorded integer falls wholly inside one bin.
  const durationEdges = [0.5, 1.5, 2.5, 4.5, 8.5, 16.5, 32.5, 64.5, 128.5, 256.5, 512.5];
  while (durationEdges[durationEdges.length - 1]! <= Math.max(...durationValues)) { durationEdges.push((durationEdges[durationEdges.length - 1]! - 0.5) * 2 + 0.5); }
  const costLow = Math.min(...costValues); const costHigh = Math.max(...costValues) * 1.0001;
  const costEdges = Array.from({ length: 15 }, (_, i) => costLow * (costHigh / costLow) ** (i / 14));
  for (const narrow of [false, true]) {
    const suffix = narrow ? '-mobile' : '';
    fs.writeFileSync(path.join(path.dirname(out), 'assets', `duration${suffix}.svg`), figureSvg(durationValues, durationAnalysis.lognormal, true, 'minutes', durationEdges, narrow));
    fs.writeFileSync(path.join(path.dirname(out), 'assets', `cost${suffix}.svg`), figureSvg(costValues, costAnalysis.lognormal, false, 'USD', costEdges, narrow));
  }
  fs.writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(`wrote ${out}: ${rows.length} stage-measurement rows (${durationValues.length} positive durations, ${costValues.length} positive priced costs)\n`);
}

main();

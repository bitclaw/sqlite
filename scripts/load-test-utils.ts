#!/usr/bin/env bun
/**
 * Shared load test utilities for application-level HTTP throughput testing.
 *
 * Unlike benchmark.ts (which tests raw SQLite pool.exec() calls), these utilities
 * measure end-to-end HTTP performance through the full stack: HTTP server, middleware,
 * the ORM/query layer, SSR rendering, etc.
 *
 * Usage:
 *   Import into app-specific load tests:
 *     import { runLoadTest, formatResults } from '@bitclaw/sqlite/load-test-utils'
 *
 *   Or run directly for a quick test:
 *     bun run packages/sqlite/scripts/load-test-utils.ts --url http://localhost:3001
 */

import { isIP, isIPv6 } from 'node:net';
import { checkServerIdentity, type PeerCertificate } from 'node:tls';

/* ------------------------------------------------------------------
 * Types
 * ------------------------------------------------------------------ */
export type LoadTestConfig = {
  /** Base URL of the application (e.g., http://localhost:3001) */
  baseUrl: string;
  /** Endpoints to test, relative to baseUrl */
  endpoints: EndpointConfig[];
  /** Concurrency levels to test */
  concurrencyLevels: number[];
  /** Duration per scenario in seconds */
  durationSec: number;
  /** Optional: warm-up requests before timing */
  warmupRequests?: number;
  /**
   * Optional: number of times to repeat each scenario (default 1).
   * When > 1, each (endpoint, concurrency) runs N times and results are
   * aggregated — medians for throughput/latency, plus a coefficient of
   * variation so run-to-run dispersion is visible. Defends against the
   * ~±30% single-run variance seen on virtualized hosts (e.g. WSL2).
   */
  repeat?: number;
  /**
   * Optional: stops the test when aborted. Workers stop issuing requests,
   * in-flight requests are cancelled, and runLoadTest rejects with
   * `signal.reason`. Use it to bound a run that must not outlive its
   * caller (a job timeout, a lost lease, Ctrl-C).
   */
  signal?: AbortSignal;
  /**
   * Optional: an IP address to connect to instead of resolving baseUrl's
   * host. Host and the TLS name stay baseUrl's host, and the certificate is
   * still checked against it. Redirects are not followed, since the next
   * hop would be resolved again. Use it to send the run to an address the
   * caller has already checked, so DNS rebinding cannot move it.
   */
  connectTo?: string;
};

export type EndpointConfig = {
  /** Path relative to baseUrl (e.g., '/healthcheck') */
  path: string;
  /** HTTP method (default: GET) */
  method?: string;
  /** Request body for POST/PUT */
  body?: string;
  /** Additional headers */
  headers?: Record<string, string>;
  /** Human-readable label */
  label?: string;
  /**
   * Per-worker cookie pool. When set, each concurrent worker i receives
   * `Cookie: cookiePool[i % cookiePool.length]` instead of the shared
   * `headers.Cookie`. Use for multi-user load tests where each worker
   * should hit a distinct session/DB.
   */
  cookiePool?: string[];
  /**
   * Per-worker resolved path pool, parallel to `cookiePool` (same index
   * pairs the same session's cookie with its own path). When set, each
   * concurrent worker i requests `pathPool[i % pathPool.length]` instead of
   * the shared `path`. Use for multi-tenant apps where the authenticated
   * URL is scoped per-session (e.g. `/workspace/wsp_abc/dashboard`) rather
   * than a single flat path every session can hit. `path` is still used as
   * the scenario's label/fallback when `pathPool` is absent or empty.
   */
  pathPool?: string[];
  /**
   * Count a 3xx as a failure and do not follow it. For an authenticated
   * page a redirect means the session was refused, usually to a login page
   * that answers 200 and would otherwise read as a success.
   */
  failOnRedirect?: boolean;
  /**
   * Text the response body must contain to count as a success: something
   * only the real page renders, so an error or rate-limit page that answers
   * 200 fails instead.
   */
  mustInclude?: string;
};

/** The per-endpoint checks measureResponseTime applies to each response. */
export type ResponseCheck = Pick<EndpointConfig, 'failOnRedirect' | 'mustInclude'>;

export type RequestResult = {
  statusCode: number;
  latencyMs: number;
  success: boolean;
  bodySize: number;
};

export type ScenarioResult = {
  endpoint: string;
  label: string;
  method: string;
  concurrency: number;
  durationSec: number;

  totalRequests: number;
  successCount: number;
  failCount: number;
  successRate: number;

  throughput: number; // req/s

  p50: number;
  p95: number;
  p99: number;
  min: number;
  max: number;
  avg: number;

  statusCodes: Record<number, number>;
  avgBodySize: number;

  via?: 'cdn' | 'direct';

  /**
   * Variance fields — only populated when the scenario was run more than
   * once (LoadTestConfig.repeat > 1). Absent for single-run scenarios, so
   * the single-run output shape is unchanged.
   */
  runs?: number;
  /** Lowest per-run throughput (req/s) across the N runs. */
  throughputMin?: number;
  /** Highest per-run throughput (req/s) across the N runs. */
  throughputMax?: number;
  /** Coefficient of variation of throughput across runs, as a percent. */
  throughputCoV?: number;
  /** Median of the per-run p95 values (NOT p95 of pooled latencies). */
  p95Median?: number;
};

export type LoadTestResults = {
  baseUrl: string;
  startedAt: string;
  completedAt: string;
  scenarios: ScenarioResult[];
};

/* ------------------------------------------------------------------
 * Percentile calculation (reused from benchmark.ts)
 * ------------------------------------------------------------------ */
export function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const loVal = sorted[lo] ?? 0;
  const hiVal = sorted[hi] ?? 0;
  if (lo === hi) return loVal;
  return loVal + (hiVal - loVal) * (idx - lo);
}

/* ------------------------------------------------------------------
 * Pinned address
 * ------------------------------------------------------------------ */
export type PinnedRequest = {
  /** The URL with its host replaced by the address. */
  url: string;
  /** Headers to add last: Host is the original host. */
  headers: Record<string, string>;
  /** fetch options: the TLS name and the certificate check. */
  init: {
    redirect?: 'manual';
    tls?: {
      serverName: string;
      checkServerIdentity: (
        host: string,
        cert: PeerCertificate
      ) => Error | undefined;
    };
  };
};

/**
 * A request for `url` sent to `connectTo` (an IP address) as `url`'s host.
 * With no `connectTo`, the URL unchanged and nothing added.
 */
export function pinRequest(url: string, connectTo?: string): PinnedRequest {
  if (!connectTo) return { url, headers: {}, init: {} };
  if (!isIP(connectTo)) {
    throw new Error(`connectTo must be an IP address, got ${connectTo}`);
  }
  const parsed = new URL(url);
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  const pinned = new URL(url);
  pinned.hostname = isIPv6(connectTo) ? `[${connectTo}]` : connectTo;
  return {
    url: pinned.toString(),
    headers: { Host: parsed.host },
    init: {
      redirect: 'manual',
      ...(parsed.protocol === 'https:'
        ? {
            tls: {
              serverName: hostname,
              checkServerIdentity: (_host: string, cert: PeerCertificate) =>
                checkServerIdentity(hostname, cert)
            }
          }
        : {})
    }
  };
}

/* ------------------------------------------------------------------
 * Single request measurement
 * ------------------------------------------------------------------ */
export async function measureResponseTime(
  url: string,
  method = 'GET',
  body?: string,
  headers?: Record<string, string>,
  signal?: AbortSignal,
  check: ResponseCheck = {},
  connectTo?: string
): Promise<RequestResult> {
  const start = performance.now();
  const pinned = pinRequest(url, connectTo);
  try {
    const response = await fetch(pinned.url, {
      method,
      signal,
      redirect: check.failOnRedirect ? 'manual' : 'follow',
      body: method !== 'GET' ? body : undefined,
      headers: {
        Accept: 'text/html,application/json',
        'User-Agent': 'sqlite-saas-load-test/1.0',
        ...headers,
        ...pinned.headers
      },
      ...pinned.init
    });
    const responseBody = await response.text();
    const latencyMs = performance.now() - start;

    return {
      statusCode: response.status,
      latencyMs,
      success:
        response.status >= 200 &&
        response.status < (check.failOnRedirect ? 300 : 400) &&
        (check.mustInclude === undefined ||
          responseBody.includes(check.mustInclude)),
      bodySize: responseBody.length
    };
  } catch {
    return {
      statusCode: 0,
      latencyMs: performance.now() - start,
      success: false,
      bodySize: 0
    };
  }
}

/* ------------------------------------------------------------------
 * Worker loop for sustained load
 * ------------------------------------------------------------------ */
async function workerLoop(
  url: string,
  method: string,
  body: string | undefined,
  headers: Record<string, string> | undefined,
  endTs: number,
  results: RequestResult[],
  signal?: AbortSignal,
  check: ResponseCheck = {},
  connectTo?: string
): Promise<void> {
  while (performance.now() < endTs && !signal?.aborted) {
    const result = await measureResponseTime(
      url,
      method,
      body,
      headers,
      signal,
      check,
      connectTo
    );
    if (signal?.aborted) return;
    results.push(result);
  }
}

/* ------------------------------------------------------------------
 * Run a single scenario (one endpoint at one concurrency level)
 * ------------------------------------------------------------------ */
async function runScenario(
  baseUrl: string,
  endpoint: EndpointConfig,
  concurrency: number,
  durationSec: number,
  warmupRequests: number,
  signal?: AbortSignal,
  connectTo?: string
): Promise<ScenarioResult> {
  const hasPathPool = endpoint.pathPool && endpoint.pathPool.length > 0;
  const url = `${baseUrl}${endpoint.path}`;
  const urlFor = (path: string) => `${baseUrl}${path}`;
  const method = endpoint.method ?? 'GET';
  const label = endpoint.label ?? endpoint.path;
  const check: ResponseCheck = {
    failOnRedirect: endpoint.failOnRedirect,
    mustInclude: endpoint.mustInclude
  };

  // Warm-up phase
  if (warmupRequests > 0) {
    const warmupUrl = hasPathPool ? urlFor(endpoint.pathPool![0]!) : url;
    const warmupHeaders =
      endpoint.cookiePool && endpoint.cookiePool.length > 0
        ? { ...endpoint.headers, Cookie: endpoint.cookiePool[0]! }
        : endpoint.headers;
    const warmups = Array.from(
      { length: Math.min(warmupRequests, concurrency) },
      () =>
        measureResponseTime(
          warmupUrl,
          method,
          endpoint.body,
          warmupHeaders,
          signal,
          check,
          connectTo
        )
    );
    await Promise.allSettled(warmups);
  }

  // Measurement phase
  const results: RequestResult[] = [];
  const endTs = performance.now() + durationSec * 1000;

  const workers = Array.from({ length: concurrency }, (_, i) => {
    const workerUrl = hasPathPool
      ? urlFor(endpoint.pathPool![i % endpoint.pathPool!.length]!)
      : url;
    const headers =
      endpoint.cookiePool && endpoint.cookiePool.length > 0
        ? { ...endpoint.headers, Cookie: endpoint.cookiePool[i % endpoint.cookiePool.length]! }
        : endpoint.headers;
    return workerLoop(
      workerUrl,
      method,
      endpoint.body,
      headers,
      endTs,
      results,
      signal,
      check,
      connectTo
    );
  });
  await Promise.allSettled(workers);

  // Calculate metrics
  const latencies = results.map(r => r.latencyMs).sort((a, b) => a - b);
  const successCount = results.filter(r => r.success).length;
  const failCount = results.length - successCount;
  const totalBodySize = results.reduce((sum, r) => sum + r.bodySize, 0);

  const statusCodes: Record<number, number> = {};
  for (const r of results) {
    statusCodes[r.statusCode] = (statusCodes[r.statusCode] ?? 0) + 1;
  }

  return {
    endpoint: endpoint.path,
    label,
    method,
    concurrency,
    durationSec,

    totalRequests: results.length,
    successCount,
    failCount,
    successRate: results.length > 0 ? (successCount / results.length) * 100 : 0,

    throughput: results.length / durationSec,

    p50: percentile(latencies, 50),
    p95: percentile(latencies, 95),
    p99: percentile(latencies, 99),
    min: latencies[0] ?? 0,
    max: latencies.at(-1) ?? 0,
    avg:
      latencies.length > 0
        ? latencies.reduce((a, b) => a + b, 0) / latencies.length
        : 0,

    statusCodes,
    avgBodySize: results.length > 0 ? totalBodySize / results.length : 0
  };
}

/* ------------------------------------------------------------------
 * Multi-run aggregation
 * ------------------------------------------------------------------ */
function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 !== 0
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function coefficientOfVariation(values: number[]): number {
  if (values.length < 2) return 0;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  if (mean === 0) return 0;
  const variance =
    values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length;
  return (Math.sqrt(variance) / mean) * 100;
}

/**
 * Collapse N per-run ScenarioResults into one. Threshold-checked fields
 * (throughput, successRate) use the median so a single outlier run does not
 * flip pass/fail; counts are summed; variance fields expose dispersion.
 * A single run is returned unchanged (no variance fields → identical shape).
 */
function aggregateRuns(runs: ScenarioResult[]): ScenarioResult {
  if (runs.length === 1) return runs[0]!;

  const first = runs[0]!;
  const throughputs = runs.map(r => r.throughput);

  const statusCodes: Record<number, number> = {};
  for (const r of runs) {
    for (const [code, count] of Object.entries(r.statusCodes)) {
      statusCodes[Number(code)] = (statusCodes[Number(code)] ?? 0) + count;
    }
  }

  const p95Median = median(runs.map(r => r.p95));

  return {
    endpoint: first.endpoint,
    label: first.label,
    method: first.method,
    concurrency: first.concurrency,
    durationSec: first.durationSec,

    totalRequests: runs.reduce((s, r) => s + r.totalRequests, 0),
    successCount: runs.reduce((s, r) => s + r.successCount, 0),
    failCount: runs.reduce((s, r) => s + r.failCount, 0),
    successRate: median(runs.map(r => r.successRate)),

    throughput: median(throughputs),

    p50: median(runs.map(r => r.p50)),
    p95: p95Median,
    p99: median(runs.map(r => r.p99)),
    min: Math.min(...runs.map(r => r.min)),
    max: Math.max(...runs.map(r => r.max)),
    avg: runs.reduce((s, r) => s + r.avg, 0) / runs.length,

    statusCodes,
    avgBodySize: runs.reduce((s, r) => s + r.avgBodySize, 0) / runs.length,

    via: first.via,

    runs: runs.length,
    throughputMin: Math.min(...throughputs),
    throughputMax: Math.max(...throughputs),
    throughputCoV: coefficientOfVariation(throughputs),
    p95Median
  };
}

/* ------------------------------------------------------------------
 * Main load test runner
 * ------------------------------------------------------------------ */
export async function runLoadTest(
  config: LoadTestConfig
): Promise<LoadTestResults> {
  const startedAt = new Date().toISOString();
  const scenarios: ScenarioResult[] = [];
  const warmup = config.warmupRequests ?? 5;
  const repeat = Math.max(1, config.repeat ?? 1);

  for (const endpoint of config.endpoints) {
    for (const concurrency of config.concurrencyLevels) {
      const runs: ScenarioResult[] = [];
      for (let i = 0; i < repeat; i++) {
        config.signal?.throwIfAborted();
        runs.push(
          await runScenario(
            config.baseUrl,
            endpoint,
            concurrency,
            config.durationSec,
            warmup,
            config.signal,
            config.connectTo
          )
        );
      }
      scenarios.push(aggregateRuns(runs));
    }
  }
  config.signal?.throwIfAborted();

  return {
    baseUrl: config.baseUrl,
    startedAt,
    completedAt: new Date().toISOString(),
    scenarios
  };
}

/* ------------------------------------------------------------------
 * Format results as a table
 * ------------------------------------------------------------------ */
export function formatResults(results: LoadTestResults): string {
  const lines: string[] = [];

  lines.push('');
  lines.push('='.repeat(100));
  lines.push('  APPLICATION-LEVEL LOAD TEST RESULTS');
  lines.push(`  Target: ${results.baseUrl}`);
  lines.push(`  Started: ${results.startedAt}`);
  lines.push(`  Completed: ${results.completedAt}`);
  lines.push('='.repeat(100));
  lines.push('');

  // Show the variance column only when at least one scenario was repeated.
  // Single-run output keeps its original columns unchanged.
  const showCoV = results.scenarios.some(s => (s.runs ?? 1) > 1);

  // Summary table header
  const headerCols = [
    'Endpoint'.padEnd(25),
    'Conc'.padStart(5),
    'Req/s'.padStart(8),
    'Total'.padStart(7),
    'P50ms'.padStart(8),
    'P95ms'.padStart(8),
    'P99ms'.padStart(8),
    'Success'.padStart(8),
    'AvgBody'.padStart(8)
  ];
  if (showCoV) {
    headerCols.push('Runs'.padStart(5), 'CoV%'.padStart(7));
  }
  const header = headerCols.join(' | ');

  lines.push(header);
  lines.push('-'.repeat(header.length));

  for (const s of results.scenarios) {
    const cols = [
      s.label.padEnd(25).slice(0, 25),
      String(s.concurrency).padStart(5),
      s.throughput.toFixed(0).padStart(8),
      String(s.totalRequests).padStart(7),
      s.p50.toFixed(1).padStart(8),
      s.p95.toFixed(1).padStart(8),
      s.p99.toFixed(1).padStart(8),
      `${s.successRate.toFixed(1)}%`.padStart(8),
      formatBytes(s.avgBodySize).padStart(8)
    ];
    if (showCoV) {
      cols.push(
        String(s.runs ?? 1).padStart(5),
        (s.throughputCoV !== undefined
          ? `±${s.throughputCoV.toFixed(0)}%`
          : '-'
        ).padStart(7)
      );
    }
    lines.push(cols.join(' | '));
  }

  lines.push('');

  // Stack-overhead note
  lines.push('-'.repeat(100));
  lines.push(
    '  NOTE: Application-level throughput (full HTTP stack) is lower than raw'
  );
  lines.push(
    '  pool.exec() benchmarks due to HTTP overhead, middleware, the ORM/query'
  );
  lines.push('  layer, SSR rendering, and serialization.');
  if (showCoV) {
    lines.push(
      '  CoV% = coefficient of variation of throughput across repeated runs'
    );
    lines.push('  (higher = noisier host; treat deltas below CoV% as noise).');
  }
  lines.push('-'.repeat(100));
  lines.push('');

  // Status code breakdown
  lines.push('  Status Code Breakdown:');
  for (const s of results.scenarios) {
    const codes = Object.entries(s.statusCodes)
      .map(([code, count]) => `${code}:${count}`)
      .join(', ');
    lines.push(`    ${s.label} @${s.concurrency}: ${codes}`);
  }
  lines.push('');

  return lines.join('\n');
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${Math.round(bytes)}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/* ------------------------------------------------------------------
 * CLI: run directly for a quick smoke test
 * ------------------------------------------------------------------ */
async function main() {
  const args = process.argv.slice(2);
  const urlIdx = args.indexOf('--url');
  const baseUrl =
    (urlIdx !== -1 ? args[urlIdx + 1] : undefined) ?? 'http://localhost:3001';

  if (args.includes('--help')) {
    process.exit(0);
  }

  // Quick smoke test against the provided URL
  const _results = await runLoadTest({
    baseUrl,
    endpoints: [{ path: '/', label: 'Homepage' }],
    concurrencyLevels: [1, 10],
    durationSec: 5,
    warmupRequests: 3
  });
}

// Run if executed directly
if (import.meta.path === Bun.main) {
  main().catch(err => {
    console.error('Load test failed:', err);
    process.exit(1);
  });
}

import { afterAll, describe, expect, test } from 'bun:test';
import {
  formatResults,
  measureResponseTime,
  pinRequest,
  type LoadTestResults,
  runLoadTest,
  type ScenarioResult
} from './load-test-utils';

function makeScenario(overrides: Partial<ScenarioResult> = {}): ScenarioResult {
  return {
    endpoint: '/dashboard',
    label: 'Dashboard',
    method: 'GET',
    concurrency: 100,
    durationSec: 10,
    totalRequests: 12_000,
    successCount: 12_000,
    failCount: 0,
    successRate: 100,
    throughput: 1200,
    p50: 60,
    p95: 150,
    p99: 240,
    min: 5,
    max: 400,
    avg: 70,
    statusCodes: { 200: 12_000 },
    avgBodySize: 6400,
    ...overrides
  };
}

function makeResults(scenarios: ScenarioResult[]): LoadTestResults {
  return {
    baseUrl: 'http://localhost:3000',
    startedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    scenarios
  };
}

describe('formatResults — stack-overhead note', () => {
  test('given any results, when formatted, then note does not mention Prisma', () => {
    const report = formatResults(makeResults([makeScenario()]));
    expect(report).not.toContain('Prisma');
  });

  test('given any results, when formatted, then note omits stale hardcoded pool numbers', () => {
    const report = formatResults(makeResults([makeScenario()]));
    expect(report).not.toContain('6,102-13,781');
  });

  test('given any results, when formatted, then note credits the ORM/query layer generically', () => {
    const report = formatResults(makeResults([makeScenario()]));
    expect(report).toContain('ORM/query');
  });
});

describe('runLoadTest — pathPool', () => {
  test('given a pathPool, when concurrency exceeds the pool size, then each worker requests its own path, round-robin', async () => {
    const requestedPaths: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        requestedPaths.push(new URL(req.url).pathname);
        return new Response('ok');
      }
    });

    try {
      const results = await runLoadTest({
        baseUrl: `http://localhost:${server.port}`,
        endpoints: [
          {
            path: '/workspace/{workspaceId}/dashboard',
            label: 'Dashboard',
            pathPool: [
              '/workspace/wsp_a/dashboard',
              '/workspace/wsp_b/dashboard',
              '/workspace/wsp_c/dashboard'
            ]
          }
        ],
        concurrencyLevels: [5],
        durationSec: 1,
        warmupRequests: 0
      });

      expect(results.scenarios[0]?.successRate).toBe(100);
      const uniquePaths = new Set(requestedPaths);
      expect(uniquePaths).toEqual(
        new Set([
          '/workspace/wsp_a/dashboard',
          '/workspace/wsp_b/dashboard',
          '/workspace/wsp_c/dashboard'
        ])
      );
      // Never the literal template path - pathPool must fully override it.
      expect(requestedPaths).not.toContain('/workspace/{workspaceId}/dashboard');
    } finally {
      server.stop();
    }
  });

  test('given no pathPool, when run, then the literal path is used for every request (unchanged behavior)', async () => {
    const requestedPaths: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        requestedPaths.push(new URL(req.url).pathname);
        return new Response('ok');
      }
    });

    try {
      await runLoadTest({
        baseUrl: `http://localhost:${server.port}`,
        endpoints: [{ path: '/dashboard', label: 'Dashboard' }],
        concurrencyLevels: [3],
        durationSec: 1,
        warmupRequests: 0
      });

      expect(new Set(requestedPaths)).toEqual(new Set(['/dashboard']));
    } finally {
      server.stop();
    }
  });
});

describe('formatResults — variance (CoV) column', () => {
  test('given single-run scenarios, when formatted, then no CoV column is shown', () => {
    const report = formatResults(makeResults([makeScenario()]));
    expect(report).not.toContain('CoV%');
    expect(report).not.toContain('Runs');
  });

  test('given a repeated scenario, when formatted, then a CoV column appears', () => {
    const report = formatResults(
      makeResults([
        makeScenario({ runs: 3, throughputCoV: 18, p95Median: 150 })
      ])
    );
    expect(report).toContain('CoV%');
    expect(report).toContain('±18%');
    expect(report).toContain('coefficient of variation');
  });
});

describe('runLoadTest — signal', () => {
  test('given a signal aborted mid-scenario, when running, then requests stop and it rejects with the reason', async () => {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        requests++;
        return new Response('ok');
      }
    });

    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new Error('job timed out')), 200);
      const started = performance.now();

      await expect(
        runLoadTest({
          baseUrl: `http://localhost:${server.port}`,
          endpoints: [{ path: '/a' }, { path: '/b' }],
          concurrencyLevels: [3, 6],
          durationSec: 5,
          warmupRequests: 0,
          signal: controller.signal
        })
      ).rejects.toThrow('job timed out');

      // Four 5s scenarios without the signal; aborted at 200ms.
      expect(performance.now() - started).toBeLessThan(1500);
      // A request already on the socket when abort fired can still land.
      await Bun.sleep(50);
      const afterAbort = requests;
      await Bun.sleep(200);
      expect(requests).toBe(afterAbort);
    } finally {
      server.stop();
    }
  });

  test('given an already aborted signal, when running, then no request is sent', async () => {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      fetch() {
        requests++;
        return new Response('ok');
      }
    });

    try {
      await expect(
        runLoadTest({
          baseUrl: `http://localhost:${server.port}`,
          endpoints: [{ path: '/a' }],
          concurrencyLevels: [2],
          durationSec: 1,
          warmupRequests: 2,
          signal: AbortSignal.abort()
        })
      ).rejects.toThrow();
      expect(requests).toBe(0);
    } finally {
      server.stop();
    }
  });
});

describe('measureResponseTime checks', () => {
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === '/private') return Response.redirect('/login', 307);
      if (path === '/login') return new Response('<h1>Sign in</h1>');
      if (path === '/limited') return new Response('<p>Too many requests</p>');
      return new Response('<h1>Analytics</h1>');
    }
  });
  const base = `http://127.0.0.1:${server.port}`;
  afterAll(() => server.stop(true));

  test('a followed redirect to a 200 page counts as success by default', async () => {
    const r = await measureResponseTime(`${base}/private`);
    expect(r.statusCode).toBe(200);
    expect(r.success).toBe(true);
  });

  test('failOnRedirect stops at the 3xx and fails it', async () => {
    const r = await measureResponseTime(`${base}/private`, 'GET', undefined, undefined, undefined, {
      failOnRedirect: true
    });
    expect(r.statusCode).toBe(307);
    expect(r.success).toBe(false);
  });

  test('mustInclude fails a 200 page without the expected text', async () => {
    const check = { mustInclude: 'Analytics' };
    const limited = await measureResponseTime(`${base}/limited`, 'GET', undefined, undefined, undefined, check);
    const real = await measureResponseTime(`${base}/page`, 'GET', undefined, undefined, undefined, check);
    expect(limited.success).toBe(false);
    expect(real.success).toBe(true);
  });
});

describe('connectTo', () => {
  const hosts: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req) {
      hosts.push(req.headers.get('host') ?? '');
      const path = new URL(req.url).pathname;
      if (path === '/private') return Response.redirect('/login', 307);
      return new Response('<h1>Analytics</h1>');
    }
  });
  afterAll(() => server.stop(true));

  test('a name that does not resolve is reached at the given address, as its own Host', async () => {
    hosts.length = 0;
    const r = await measureResponseTime(
      `http://app.invalid:${server.port}/page`,
      'GET',
      undefined,
      undefined,
      undefined,
      {},
      '127.0.0.1'
    );
    expect(r.statusCode).toBe(200);
    expect(r.success).toBe(true);
    expect(hosts).toEqual([`app.invalid:${server.port}`]);
  });

  test('runLoadTest sends every request to connectTo', async () => {
    hosts.length = 0;
    const results = await runLoadTest({
      baseUrl: `http://app.invalid:${server.port}`,
      endpoints: [{ path: '/page' }],
      concurrencyLevels: [2],
      durationSec: 0.2,
      warmupRequests: 0,
      connectTo: '127.0.0.1'
    });
    expect(results.scenarios[0]!.failCount).toBe(0);
    expect(results.scenarios[0]!.successCount).toBeGreaterThan(0);
  });

  test('a redirect is not followed, since its target would be resolved again', async () => {
    const r = await measureResponseTime(
      `http://app.invalid:${server.port}/private`,
      'GET',
      undefined,
      undefined,
      undefined,
      {},
      '127.0.0.1'
    );
    expect(r.statusCode).toBe(307);
  });

  test('https keeps the TLS name and checks the certificate against the original host', () => {
    const pinned = pinRequest('https://app.example.com/a?b=1', '203.0.113.7');
    expect(pinned.url).toBe('https://203.0.113.7/a?b=1');
    expect(pinned.headers).toEqual({ Host: 'app.example.com' });
    const tls = pinned.init.tls!;
    expect(tls.serverName).toBe('app.example.com');
    const cert = (name: string) =>
      ({ subject: { CN: name }, subjectaltname: `DNS:${name}` }) as never;
    expect(tls.checkServerIdentity('203.0.113.7', cert('app.example.com'))).toBeUndefined();
    expect(tls.checkServerIdentity('203.0.113.7', cert('evil.example.net'))).toBeInstanceOf(Error);
  });

  test('an IPv6 address is bracketed, and a name is refused', () => {
    expect(pinRequest('https://app.example.com:8443/', '2001:db8::1').url).toBe(
      'https://[2001:db8::1]:8443/'
    );
    expect(() => pinRequest('https://app.example.com/', 'other.example.com')).toThrow(
      'connectTo must be an IP address'
    );
  });

  test('no connectTo leaves the request unchanged', () => {
    expect(pinRequest('https://app.example.com/')).toEqual({
      url: 'https://app.example.com/',
      headers: {},
      init: {}
    });
  });
});

import { Database } from 'bun:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { setWalModeWithRetry } from './wal-mode';
import { WriteMutexMap } from './write-mutex';

export type TenantDbConfig = {
  maxConnections?: number;
  idleTimeoutMs?: number;
  cleanupIntervalMs?: number;
  /**
   * How many open connections one cleanup tick checkpoints and optimizes
   * (default 20), least recently maintained first. The tick used to do every
   * open connection in one synchronous loop: with a few hundred tenant DBs
   * open that blocked the event loop for seconds, once a minute.
   */
  maintenanceBatch?: number;
  onOpen?: (db: Database, tenantId: string) => void;
  wrapDb?: (raw: Database, tenantId: string) => Database;
};

export type TenantDbManager = {
  getDb: (tenantId: string, dbPath: string) => Database;
  withWriteLock: <T>(tenantId: string, fn: () => T | Promise<T>) => Promise<T>;
  evict: (tenantId: string) => void;
  evictIdle: (maxIdleMs?: number) => number;
  /**
   * Checkpoint and optimize up to `limit` connections (default:
   * maintenanceBatch), least recently maintained first. Returns how many it
   * did. The cleanup tick calls this; exposed for callers that schedule
   * their own maintenance.
   */
  maintain: (limit?: number) => number;
  closeAll: () => void;
  getStats: () => { activeConnections: number; oldestAccess: number | null };
};

type TenantConnection = {
  db: Database;
  lastAccessed: number;
  lastMaintained: number;
};

const applyPragmas = (db: Database, dbPath: string): void => {
  if (dbPath !== ':memory:') {
    // busy_timeout first: correct for ordinary statement contention (see
    // wal-mode.ts for why the WAL switch itself needs its own retry).
    db.run('PRAGMA busy_timeout = 10000');
    setWalModeWithRetry(db);
  }
  db.run('PRAGMA synchronous = NORMAL');
  // 2MB page cache, down from 20MB (2026-12-03). A tenant DB whose pages
  // were all written keeps them cached while it stays open: 6.3MB of
  // anonymous memory per open DB at 20MB against 2.5MB at 2MB, on a CX23
  // with 5MB user DBs. Light use measured no slower (warpkit
  // docs/warpkit/performance.md, "Large user databases on a CX23").
  db.run('PRAGMA cache_size = -2000');
  db.run('PRAGMA temp_store = MEMORY');
  db.run('PRAGMA mmap_size = 268435456'); // 256MB
  db.run('PRAGMA foreign_keys = ON');
};

export const createTenantDbManager = (
  config?: TenantDbConfig
): TenantDbManager => {
  const maxConnections = config?.maxConnections ?? 200;
  const idleTimeoutMs = config?.idleTimeoutMs ?? 300_000;
  const cleanupIntervalMs = config?.cleanupIntervalMs ?? 60_000;
  const maintenanceBatch = config?.maintenanceBatch ?? 20;

  const connections = new Map<string, TenantConnection>();
  const writeMutexes = new WriteMutexMap();
  let cleanupIntervalId: ReturnType<typeof setInterval> | null = null;

  const startCleanup = (): void => {
    if (cleanupIntervalId) return;
    cleanupIntervalId = setInterval(() => {
      evictIdle();
      maintain();
    }, cleanupIntervalMs);
    if (cleanupIntervalId.unref) {
      cleanupIntervalId.unref();
    }
  };

  // A bounded slice per call, so the event loop is never held for long:
  // SQLite's own autocheckpoint keeps each WAL in check between visits, and
  // close() checkpoints too. A connection with a write in flight is left
  // for a later call.
  const maintain = (limit: number = maintenanceBatch): number => {
    const due = [...connections.entries()]
      .filter(([id]) => !writeMutexes.isLocked(id))
      .sort((a, b) => a[1].lastMaintained - b[1].lastMaintained)
      .slice(0, Math.max(0, limit));
    for (const [, conn] of due) {
      try {
        conn.db.run('PRAGMA wal_checkpoint(PASSIVE)');
        conn.db.run('PRAGMA optimize');
      } catch {
        // Non-critical
      }
      conn.lastMaintained = Date.now();
    }
    return due.length;
  };

  // A tenant with an in-flight withWriteLock call must never be evicted:
  // closing its connection out from under a queued-or-running write breaks
  // the write mid-statement, and deleting its mutex hands the *next* caller
  // a brand-new WriteMutex - silently defeating serialization for that
  // tenant, since two callers now hold logically-independent locks over the
  // same underlying resource.
  const evict = (tenantId: string): void => {
    if (writeMutexes.isLocked(tenantId)) return;
    const entry = connections.get(tenantId);
    if (entry) {
      try {
        entry.db.close();
      } catch {
        // Ignore
      }
      connections.delete(tenantId);
      writeMutexes.delete(tenantId);
    }
  };

  const evictIdle = (maxIdleMs: number = idleTimeoutMs): number => {
    const now = Date.now();
    let evicted = 0;
    for (const [id, conn] of connections) {
      if (now - conn.lastAccessed > maxIdleMs) {
        if (writeMutexes.isLocked(id)) continue;
        try {
          conn.db.close();
        } catch {
          // Ignore
        }
        connections.delete(id);
        writeMutexes.delete(id);
        evicted++;
      }
    }
    return evicted;
  };

  const getDb = (tenantId: string, dbPath: string): Database => {
    const cached = connections.get(tenantId);
    if (cached) {
      cached.lastAccessed = Date.now();
      return cached.db;
    }

    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const raw = new Database(dbPath);
    applyPragmas(raw, dbPath);

    try {
      config?.onOpen?.(raw, tenantId);
    } catch (err) {
      raw.close();
      throw err;
    }

    const db = config?.wrapDb ? config.wrapDb(raw, tenantId) : raw;

    const openedAt = Date.now();
    connections.set(tenantId, {
      db,
      lastAccessed: openedAt,
      lastMaintained: openedAt
    });

    if (connections.size > maxConnections) {
      // Pick the least-recently-used connection that isn't currently
      // write-locked - see the comment on evict() for why a locked tenant
      // must never be closed here. If every over-the-cap connection happens
      // to be locked, skip eviction this round rather than force-close one.
      let lruId: string | null = null;
      let lruAccessed = Number.MAX_SAFE_INTEGER;
      for (const [id, conn] of connections) {
        if (writeMutexes.isLocked(id)) continue;
        if (conn.lastAccessed < lruAccessed) {
          lruAccessed = conn.lastAccessed;
          lruId = id;
        }
      }
      if (lruId) {
        try {
          connections.get(lruId)?.db.close();
        } catch {
          // Ignore
        }
        connections.delete(lruId);
        writeMutexes.delete(lruId);
      }
    }

    startCleanup();
    return db;
  };

  const withWriteLock = <T>(
    tenantId: string,
    fn: () => T | Promise<T>
  ): Promise<T> => writeMutexes.withLock(tenantId, fn);

  const closeAll = (): void => {
    for (const [, conn] of connections) {
      try {
        conn.db.close();
      } catch {
        // Ignore
      }
    }
    connections.clear();
    if (cleanupIntervalId) {
      clearInterval(cleanupIntervalId);
      cleanupIntervalId = null;
    }
  };

  const getStats = (): {
    activeConnections: number;
    oldestAccess: number | null;
  } => {
    let oldestAccess: number | null = null;
    for (const conn of connections.values()) {
      if (oldestAccess === null || conn.lastAccessed < oldestAccess) {
        oldestAccess = conn.lastAccessed;
      }
    }
    return { activeConnections: connections.size, oldestAccess };
  };

  return {
    getDb,
    withWriteLock,
    evict,
    evictIdle,
    maintain,
    closeAll,
    getStats
  };
};

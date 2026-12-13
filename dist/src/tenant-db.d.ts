import { Database } from 'bun:sqlite';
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
    getStats: () => {
        activeConnections: number;
        oldestAccess: number | null;
    };
};
export declare const createTenantDbManager: (config?: TenantDbConfig) => TenantDbManager;
//# sourceMappingURL=tenant-db.d.ts.map
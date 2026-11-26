import { DurableObject } from "cloudflare:workers";

export type SqlParam = string | number | null;

export interface MachineRow {
  machineId: string;
  name: string;
  lastSeen: number;
  online: boolean;
}

const AUTH_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS "user" (
    "id" TEXT PRIMARY KEY,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "emailVerified" INTEGER NOT NULL DEFAULT 0,
    "image" TEXT,
    "workosId" TEXT,
    "createdAt" TEXT NOT NULL,
    "updatedAt" TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS "idx_user_email" ON "user" ("email");
  CREATE INDEX IF NOT EXISTS "idx_user_workosId" ON "user" ("workosId");
  CREATE TABLE IF NOT EXISTS "session" (
    "id" TEXT PRIMARY KEY,
    "expiresAt" TEXT NOT NULL,
    "token" TEXT NOT NULL UNIQUE,
    "createdAt" TEXT NOT NULL,
    "updatedAt" TEXT NOT NULL,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "userId" TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS "idx_session_userId" ON "session" ("userId");
  CREATE TABLE IF NOT EXISTS "account" (
    "id" TEXT PRIMARY KEY,
    "accountId" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "accessToken" TEXT,
    "refreshToken" TEXT,
    "idToken" TEXT,
    "accessTokenExpiresAt" TEXT,
    "refreshTokenExpiresAt" TEXT,
    "scope" TEXT,
    "password" TEXT,
    "createdAt" TEXT NOT NULL,
    "updatedAt" TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS "idx_account_userId" ON "account" ("userId");
  CREATE INDEX IF NOT EXISTS "idx_account_provider_account" ON "account" ("providerId", "accountId");
  CREATE TABLE IF NOT EXISTS "verification" (
    "id" TEXT PRIMARY KEY,
    "identifier" TEXT NOT NULL,
    "value" TEXT NOT NULL,
    "expiresAt" TEXT NOT NULL,
    "createdAt" TEXT,
    "updatedAt" TEXT
  );
  CREATE INDEX IF NOT EXISTS "idx_verification_identifier" ON "verification" ("identifier");
  CREATE TABLE IF NOT EXISTS "deviceCode" (
    "id" TEXT PRIMARY KEY,
    "deviceCode" TEXT NOT NULL UNIQUE,
    "userCode" TEXT NOT NULL UNIQUE,
    "userId" TEXT,
    "expiresAt" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "lastPolledAt" TEXT,
    "pollingInterval" INTEGER,
    "clientId" TEXT,
    "scope" TEXT
  );
`;

/** Per-user registry and shared auth singleton (`__better_auth__`) backed by DO SQLite. */
export class UserDO extends DurableObject<Env> {
  #authTablesReady = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS profile (id INTEGER PRIMARY KEY CHECK (id = 1), email TEXT NOT NULL, allowed INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS machines (
        machine_id TEXT PRIMARY KEY, name TEXT NOT NULL, last_seen INTEGER NOT NULL, online INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  #ensureAuthTables(): void {
    if (this.#authTablesReady) return;
    this.ctx.storage.sql.exec(AUTH_SCHEMA_SQL);
    this.#authTablesReady = true;
  }

  authQuery(sql: string, params: readonly SqlParam[] = []): Record<string, SqlParam>[] {
    this.#ensureAuthTables();
    return this.ctx.storage.sql.exec(sql, ...params).toArray() as Record<string, SqlParam>[];
  }

  authRun(sql: string, params: readonly SqlParam[] = []): { rowsWritten: number } {
    this.#ensureAuthTables();
    const cursor = this.ctx.storage.sql.exec(sql, ...params);
    return { rowsWritten: cursor.rowsWritten };
  }

  getProfile(): { email: string; allowed: boolean } | null {
    const row = this.ctx.storage.sql
      .exec<{ email: string; allowed: number }>("SELECT email, allowed FROM profile")
      .toArray()[0] as { email: string; allowed: number } | undefined;
    return row ? { email: row.email, allowed: row.allowed === 1 } : null;
  }

  setProfile(email: string, allowed: boolean): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO profile (id, email, allowed) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET email = excluded.email, allowed = excluded.allowed",
      email,
      allowed ? 1 : 0,
    );
  }

  /** Daemon control connect: creates the machine or refreshes its name and last seen. */
  registerMachine(machineId: string, name: string): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO machines (machine_id, name, last_seen) VALUES (?, ?, ?) ON CONFLICT (machine_id) DO UPDATE SET name = excluded.name, last_seen = excluded.last_seen",
      machineId,
      name,
      Date.now(),
    );
  }

  /** Reported by MachineDO as the control socket comes and goes. */
  setOnline(machineId: string, online: boolean): void {
    this.ctx.storage.sql.exec(
      "UPDATE machines SET online = ?, last_seen = ? WHERE machine_id = ?",
      online ? 1 : 0,
      Date.now(),
      machineId,
    );
  }

  hasMachine(machineId: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM machines WHERE machine_id = ?", machineId).toArray().length > 0;
  }

  listMachines(): MachineRow[] {
    return this.ctx.storage.sql
      .exec<{ machine_id: string; name: string; last_seen: number; online: number }>(
        "SELECT machine_id, name, last_seen, online FROM machines ORDER BY last_seen DESC",
      )
      .toArray()
      .map((r) => ({ machineId: r.machine_id, name: r.name, lastSeen: r.last_seen, online: r.online === 1 }));
  }
}

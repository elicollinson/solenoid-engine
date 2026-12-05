/**
 * Session Checkpoints
 *
 * Durable storage for conversation sessions and turn/step checkpoints so a
 * session can be resumed after an exit, a crash, or across machines.
 *
 * - Default local store: `SqliteCheckpointStore` (built on `bun:sqlite` in WAL
 *   mode at `~/.solenoid/checkpoints.db`).
 * - Optional remote store: `SupabaseCheckpointStore` (PostgREST connector to a
 *   Supabase Postgres project).
 * - When both are active, `CompositeCheckpointStore` writes locally first and
 *   mirrors to Supabase, and merges remote sessions on load/list so a run from
 *   another device can be resumed locally with its origin/last device shown.
 *
 * The local store keeps each checkpoint as a delta against the one before it
 * (./checkpointLog.ts) and folds a session's records on load, so `save` still
 * takes a snapshot and `load` still returns one. The Supabase mirror stores
 * snapshots.
 *
 * Each session and checkpoint stamps both `deviceId` (immutable per machine)
 * and `deviceName` (editable via `/device-name <name>`). Renaming a device
 * updates its historical records in place across both `sessions` and
 * `checkpoints`.
 */
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { getSqliteCheckpointPath, getSupabaseCheckpointConfig, } from '../config/index.js';
import { truncate } from '../core/index.js';
import { agentLogger } from '../utils/logger.js';
import { CheckpointFolds, foldRecords, parseFolded } from './checkpointLog.js';
const TITLE_MAX_CHARS = 72;
/** Derive a concise one-line session title from the first user message. */
export function deriveSessionTitle(transcript, fallback = 'Untitled session') {
    const firstUser = transcript.find((m) => m.role === 'user' && m.content.trim().length > 0);
    if (!firstUser)
        return fallback;
    const oneLine = firstUser.content.replace(/\s+/g, ' ').trim();
    return truncate(oneLine, TITLE_MAX_CHARS);
}
function rowToSessionSummary(row) {
    return {
        id: row.id,
        ...(row.parent_id ? { parentId: row.parent_id } : {}),
        title: row.title,
        status: row.status,
        originDeviceId: row.origin_device_id,
        originDeviceName: row.origin_device_name,
        lastDeviceId: row.last_device_id,
        lastDeviceName: row.last_device_name,
        lastSeq: row.last_seq,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
    };
}
/** The latest row's own fields, with the session's lists as folded from every row up to it. */
function rowToCheckpointRecord(row, lists) {
    return {
        sessionId: row.session_id,
        seq: row.seq,
        kind: row.kind,
        deviceId: row.device_id,
        deviceName: row.device_name,
        committed: Boolean(row.committed),
        turnStartSeq: row.turn_start_seq,
        transcript: lists.transcript,
        thread: lists.thread,
        ...(row.pending ? { pending: JSON.parse(row.pending) } : {}),
        createdAt: row.created_at,
    };
}
/**
 * `PRAGMA user_version` of a checkpoint file whose rows are deltas. A file at
 * 0 was written as snapshots: only its newest row per session was ever read,
 * so the rest are dropped and that row stands as the base the log grows from.
 */
const LOG_SCHEMA_VERSION = 1;
export class SqliteCheckpointStore {
    filePath;
    db;
    folds = new CheckpointFolds();
    closed = false;
    constructor(filePath = ':memory:') {
        this.filePath = filePath;
        if (filePath !== ':memory:') {
            const dir = dirname(filePath);
            if (!existsSync(dir)) {
                mkdirSync(dir, { recursive: true });
            }
        }
        this.db = new Database(filePath, { create: true });
        this.initSchema();
    }
    initSchema() {
        this.db.run('PRAGMA journal_mode = WAL;');
        this.db.run('PRAGMA synchronous = NORMAL;');
        this.db.run('PRAGMA foreign_keys = ON;');
        this.db.run(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        origin_device_id TEXT NOT NULL,
        origin_device_name TEXT NOT NULL,
        last_device_id TEXT NOT NULL,
        last_device_name TEXT NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
        this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_sessions_updated
      ON sessions (parent_id, updated_at DESC);
    `);
        this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_sessions_origin_device
      ON sessions (origin_device_id);
    `);
        this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_sessions_last_device
      ON sessions (last_device_id);
    `);
        this.db.run(`
      CREATE TABLE IF NOT EXISTS checkpoints (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        device_id TEXT NOT NULL,
        device_name TEXT NOT NULL,
        committed INTEGER NOT NULL DEFAULT 0,
        turn_start_seq INTEGER NOT NULL,
        transcript TEXT NOT NULL,
        thread TEXT NOT NULL,
        pending TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, seq),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
    `);
        this.db.run(`
      CREATE INDEX IF NOT EXISTS idx_checkpoints_device
      ON checkpoints (device_id);
    `);
        const version = this.db.query('PRAGMA user_version').get()?.user_version ?? 0;
        if (version < LOG_SCHEMA_VERSION) {
            this.db.transaction(() => {
                this.db.run(`
          DELETE FROM checkpoints
          WHERE seq < (SELECT MAX(c.seq) FROM checkpoints c WHERE c.session_id = checkpoints.session_id);
        `);
                this.db.run(`PRAGMA user_version = ${LOG_SCHEMA_VERSION};`);
            })();
        }
    }
    /** A session's stored records, oldest first, as stored. */
    storedRecords(sessionId) {
        return this.db
            .query('SELECT transcript, thread FROM checkpoints WHERE session_id = ?1 ORDER BY seq ASC')
            .all(sessionId)
            .map((row) => ({ transcript: JSON.parse(row.transcript), thread: JSON.parse(row.thread) }));
    }
    save(input) {
        return Promise.resolve(this.saveSync(input));
    }
    saveSync(input) {
        const now = new Date().toISOString();
        const tx = this.db.transaction(() => {
            const existing = this.db
                .query('SELECT last_seq, title FROM sessions WHERE id = ?1')
                .get(input.sessionId);
            const lastSeq = existing?.last_seq ?? 0;
            const seq = lastSeq + 1;
            const turnStartSeq = input.turnStartSeq ?? seq;
            const title = input.title ??
                (existing?.title && existing.title !== 'Untitled session'
                    ? existing.title
                    : deriveSessionTitle(input.transcript));
            const delta = this.folds.delta(input.sessionId, lastSeq, input, () => this.storedRecords(input.sessionId));
            this.db
                .query(`INSERT INTO sessions (
            id, parent_id, title, status,
            origin_device_id, origin_device_name,
            last_device_id, last_device_name,
            last_seq, created_at, updated_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
          ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            status = excluded.status,
            last_device_id = excluded.last_device_id,
            last_device_name = excluded.last_device_name,
            last_seq = excluded.last_seq,
            updated_at = excluded.updated_at`)
                .run(input.sessionId, input.parentId ?? null, title, input.status, input.device.id, input.device.name, input.device.id, input.device.name, seq, now, now);
            this.db
                .query(`INSERT INTO checkpoints (
            session_id, seq, kind,
            device_id, device_name,
            committed, turn_start_seq,
            transcript, thread, pending, created_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`)
                .run(input.sessionId, seq, input.kind, input.device.id, input.device.name, input.committed ? 1 : 0, turnStartSeq, JSON.stringify(delta.transcript), JSON.stringify(delta.thread), input.pending ? JSON.stringify(input.pending) : null, now);
            return { seq, turnStartSeq };
        });
        try {
            return tx();
        }
        catch (error) {
            // The delta was worked out against memory that the failed write never reached.
            this.folds.forget(input.sessionId);
            throw error;
        }
    }
    /**
     * Cache a remote session and checkpoint locally so a remote session can be
     * inspected and continued even if connectivity drops later.
     */
    cacheLoadedSessionSync(loaded) {
        const { session: s, checkpoint: c } = loaded;
        const tx = this.db.transaction(() => {
            this.db
                .query(`INSERT INTO sessions (
            id, parent_id, title, status,
            origin_device_id, origin_device_name,
            last_device_id, last_device_name,
            last_seq, created_at, updated_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
          ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            status = excluded.status,
            origin_device_id = excluded.origin_device_id,
            origin_device_name = excluded.origin_device_name,
            last_device_id = excluded.last_device_id,
            last_device_name = excluded.last_device_name,
            last_seq = MAX(sessions.last_seq, excluded.last_seq),
            updated_at = excluded.updated_at`)
                .run(s.id, s.parentId ?? null, s.title, s.status, s.originDeviceId, s.originDeviceName, s.lastDeviceId, s.lastDeviceName, s.lastSeq, s.createdAt, s.updatedAt);
            // A remote checkpoint is a snapshot: it replaces the local log outright
            // and becomes the base later saves are deltas against.
            this.db.query('DELETE FROM checkpoints WHERE session_id = ?1').run(c.sessionId);
            this.db
                .query(`INSERT INTO checkpoints (
            session_id, seq, kind,
            device_id, device_name,
            committed, turn_start_seq,
            transcript, thread, pending, created_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`)
                .run(c.sessionId, c.seq, c.kind, c.deviceId, c.deviceName, c.committed ? 1 : 0, c.turnStartSeq, JSON.stringify(c.transcript), JSON.stringify(c.thread), c.pending ? JSON.stringify(c.pending) : null, c.createdAt);
        });
        tx();
        this.folds.forget(s.id);
    }
    load(sessionIdOrPrefix) {
        const key = sessionIdOrPrefix.trim();
        if (!key)
            return Promise.resolve(undefined);
        let sessionRow = this.db
            .query('SELECT * FROM sessions WHERE id = ?1')
            .get(key);
        if (!sessionRow) {
            const matches = this.db
                .query('SELECT * FROM sessions WHERE id LIKE ?1 ORDER BY updated_at DESC LIMIT 2')
                .all(`${key}%`);
            if (matches.length > 1) {
                return Promise.reject(new Error(`Session prefix "${key}" is ambiguous (${matches.map((m) => m.id.slice(0, 8)).join(', ')})`));
            }
            sessionRow = matches[0] ?? null;
        }
        if (!sessionRow)
            return Promise.resolve(undefined);
        return Promise.resolve(this.loadCheckpointForRow(sessionRow));
    }
    loadLatest() {
        const row = this.db
            .query('SELECT * FROM sessions WHERE parent_id IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT 1')
            .get();
        if (!row)
            return Promise.resolve(undefined);
        return Promise.resolve(this.loadCheckpointForRow(row));
    }
    loadCheckpointForRow(sessionRow) {
        const cpRow = this.db
            .query('SELECT * FROM checkpoints WHERE session_id = ?1 ORDER BY seq DESC LIMIT 1')
            .get(sessionRow.id);
        if (!cpRow)
            return undefined;
        const folded = foldRecords(this.storedRecords(sessionRow.id));
        return {
            session: rowToSessionSummary(sessionRow),
            checkpoint: rowToCheckpointRecord(cpRow, {
                transcript: parseFolded(folded.transcript),
                thread: parseFolded(folded.thread),
            }),
        };
    }
    list(limit = 20) {
        const rows = this.db
            .query('SELECT * FROM sessions WHERE parent_id IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT ?1')
            .all(limit);
        return Promise.resolve(rows.map(rowToSessionSummary));
    }
    renameDevice(deviceId, newName, oldName) {
        const trimmed = newName.trim();
        const prev = oldName?.trim() || null;
        const tx = this.db.transaction(() => {
            const affected = this.db
                .query(`SELECT COUNT(*) as count FROM sessions
           WHERE origin_device_id = ?1
              OR last_device_id = ?1
              OR (?2 IS NOT NULL AND (origin_device_name = ?2 OR last_device_name = ?2))`)
                .get(deviceId, prev);
            this.db
                .query(`UPDATE sessions
           SET origin_device_name = ?1
           WHERE origin_device_id = ?2
              OR (?3 IS NOT NULL AND origin_device_name = ?3)`)
                .run(trimmed, deviceId, prev);
            this.db
                .query(`UPDATE sessions
           SET last_device_name = ?1
           WHERE last_device_id = ?2
              OR (?3 IS NOT NULL AND last_device_name = ?3)`)
                .run(trimmed, deviceId, prev);
            this.db
                .query(`UPDATE checkpoints
           SET device_name = ?1
           WHERE device_id = ?2
              OR (?3 IS NOT NULL AND device_name = ?3)`)
                .run(trimmed, deviceId, prev);
            return affected?.count ?? 0;
        });
        return Promise.resolve(tx());
    }
    reconcileOrphaned() {
        const now = new Date().toISOString();
        const tx = this.db.transaction(() => {
            const running = this.db
                .query("SELECT id, status FROM sessions WHERE status = 'running'")
                .all();
            const reconciled = [];
            for (const row of running) {
                const latest = this.db
                    .query('SELECT committed FROM checkpoints WHERE session_id = ?1 ORDER BY seq DESC LIMIT 1')
                    .get(row.id);
                const committed = Boolean(latest?.committed);
                const newStatus = committed ? 'failed' : 'idle';
                const reason = committed
                    ? 'Session was left running after a crash with committed work that may have executed; marked failed to avoid replaying side effects.'
                    : 'Session was left running after an interruption before any write committed; safely marked idle.';
                this.db
                    .query('UPDATE sessions SET status = ?1, updated_at = ?2 WHERE id = ?3')
                    .run(newStatus, now, row.id);
                reconciled.push({
                    sessionId: row.id,
                    previousStatus: row.status,
                    newStatus,
                    committed,
                    reason,
                });
            }
            return reconciled;
        });
        return Promise.resolve(tx());
    }
    delete(sessionId) {
        this.db.query('DELETE FROM sessions WHERE id = ?1').run(sessionId);
        this.folds.forget(sessionId);
        return Promise.resolve();
    }
    /** Bytes a session's checkpoints occupy, for measuring how storage grows. */
    storedBytes(sessionId) {
        return (this.db
            .query('SELECT SUM(LENGTH(transcript) + LENGTH(thread)) AS bytes FROM checkpoints WHERE session_id = ?1')
            .get(sessionId)?.bytes ?? 0);
    }
    close() {
        if (!this.closed) {
            this.closed = true;
            this.db.close();
        }
        return Promise.resolve();
    }
}
// ---------------------------------------------------------------------------
// Supabase implementation (optional remote PostgREST connector)
// ---------------------------------------------------------------------------
/**
 * Postgres DDL for the Supabase tables and indexes, following Supabase Postgres
 * best practices (`jsonb`, `timestamptz`, composite PK, FK indexes, and RLS).
 */
export function supabaseSchemaSql(tablePrefix = 'solenoid_') {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(tablePrefix)) {
        throw new Error(`Invalid table prefix: ${tablePrefix}`);
    }
    const sessions = `${tablePrefix}sessions`;
    const checkpoints = `${tablePrefix}checkpoints`;
    return `
create table if not exists public.${sessions} (
  id text primary key,
  parent_id text references public.${sessions}(id) on delete cascade,
  title text not null,
  status text not null,
  origin_device_id text not null,
  origin_device_name text not null,
  last_device_id text not null,
  last_device_name text not null,
  last_seq integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_${sessions}_parent_updated
  on public.${sessions} (parent_id, updated_at desc);
create index if not exists idx_${sessions}_origin_device
  on public.${sessions} (origin_device_id);
create index if not exists idx_${sessions}_last_device
  on public.${sessions} (last_device_id);

create table if not exists public.${checkpoints} (
  session_id text not null references public.${sessions}(id) on delete cascade,
  seq integer not null,
  kind text not null,
  device_id text not null,
  device_name text not null,
  committed boolean not null default false,
  turn_start_seq integer not null,
  transcript jsonb not null,
  thread jsonb not null,
  pending jsonb,
  created_at timestamptz not null default now(),
  primary key (session_id, seq)
);

create index if not exists idx_${checkpoints}_device
  on public.${checkpoints} (device_id);

alter table public.${sessions} enable row level security;
alter table public.${checkpoints} enable row level security;
`.trim();
}
function supabaseRowToCheckpoint(row) {
    return {
        sessionId: row.session_id,
        seq: row.seq,
        kind: row.kind,
        deviceId: row.device_id,
        deviceName: row.device_name,
        committed: Boolean(row.committed),
        turnStartSeq: row.turn_start_seq,
        transcript: Array.isArray(row.transcript)
            ? row.transcript
            : JSON.parse(String(row.transcript)),
        thread: Array.isArray(row.thread) ? row.thread : JSON.parse(String(row.thread)),
        ...(row.pending ? { pending: row.pending } : {}),
        createdAt: row.created_at,
    };
}
function trimTrailingSlashes(url) {
    let end = url.length;
    while (end > 0 && url.charCodeAt(end - 1) === 47)
        end--;
    return url.slice(0, end);
}
export class SupabaseCheckpointStore {
    baseUrl;
    apiKey;
    sessionsTable;
    checkpointsTable;
    fetchFn;
    constructor(credentials, options = {}) {
        this.baseUrl = trimTrailingSlashes(credentials.url);
        this.apiKey = credentials.apiKey;
        const prefix = credentials.tablePrefix ?? 'solenoid_';
        this.sessionsTable = `${prefix}sessions`;
        this.checkpointsTable = `${prefix}checkpoints`;
        this.fetchFn = options.fetchFn ?? fetch;
    }
    headers(extra) {
        return {
            apikey: this.apiKey,
            Authorization: `Bearer ${this.apiKey}`,
            'Content-Type': 'application/json',
            ...extra,
        };
    }
    async request(table, query, init = {}) {
        const url = `${this.baseUrl}/rest/v1/${table}${query ? `?${query}` : ''}`;
        const response = await this.fetchFn(url, {
            ...init,
            headers: this.headers(init.headers),
        });
        if (!response.ok) {
            const body = await response.text().catch(() => '');
            throw new Error(`Supabase ${init.method ?? 'GET'} ${table} failed (${response.status}): ${body}`);
        }
        if (response.status === 204)
            return undefined;
        const text = await response.text();
        return (text ? JSON.parse(text) : undefined);
    }
    /**
     * Persist a checkpoint with an explicit `seq` and `turnStartSeq` (used by
     * `CompositeCheckpointStore` to mirror the local SQLite sequence) or compute
     * the next sequence from the remote session.
     */
    async saveWithMeta(input, meta) {
        const now = new Date().toISOString();
        const existingRows = await this.request(this.sessionsTable, `id=eq.${encodeURIComponent(input.sessionId)}&select=*`);
        const existing = existingRows?.[0];
        const seq = meta?.seq ?? (existing?.last_seq ?? 0) + 1;
        const turnStartSeq = meta?.turnStartSeq ?? input.turnStartSeq ?? seq;
        const title = input.title ??
            (existing?.title && existing.title !== 'Untitled session'
                ? existing.title
                : deriveSessionTitle(input.transcript));
        const sessionRow = {
            id: input.sessionId,
            parent_id: input.parentId ?? existing?.parent_id ?? null,
            title,
            status: input.status,
            origin_device_id: existing?.origin_device_id ?? input.device.id,
            origin_device_name: existing?.origin_device_name ?? input.device.name,
            last_device_id: input.device.id,
            last_device_name: input.device.name,
            last_seq: Math.max(existing?.last_seq ?? 0, seq),
            created_at: existing?.created_at ?? now,
            updated_at: now,
        };
        await this.request(this.sessionsTable, 'on_conflict=id', {
            method: 'POST',
            headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify(sessionRow),
        });
        const checkpointRow = {
            session_id: input.sessionId,
            seq,
            kind: input.kind,
            device_id: input.device.id,
            device_name: input.device.name,
            committed: Boolean(input.committed),
            turn_start_seq: turnStartSeq,
            transcript: [...input.transcript],
            thread: [...input.thread],
            pending: input.pending ?? null,
            created_at: now,
        };
        await this.request(this.checkpointsTable, 'on_conflict=session_id,seq', {
            method: 'POST',
            headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify(checkpointRow),
        });
        return { seq, turnStartSeq };
    }
    save(input) {
        return this.saveWithMeta(input);
    }
    async load(sessionIdOrPrefix) {
        const key = sessionIdOrPrefix.trim();
        if (!key)
            return undefined;
        let rows = await this.request(this.sessionsTable, `id=eq.${encodeURIComponent(key)}&select=*`);
        if (!rows?.length) {
            rows = await this.request(this.sessionsTable, `id=like.${encodeURIComponent(`${key}*`)}&order=updated_at.desc&limit=2&select=*`);
            if (rows && rows.length > 1) {
                throw new Error(`Session prefix "${key}" is ambiguous (${rows.map((m) => m.id.slice(0, 8)).join(', ')})`);
            }
        }
        const sessionRow = rows?.[0];
        if (!sessionRow)
            return undefined;
        return this.loadCheckpointForSession(sessionRow);
    }
    async loadLatest() {
        const rows = await this.request(this.sessionsTable, 'parent_id=is.null&order=updated_at.desc&limit=1&select=*');
        const sessionRow = rows?.[0];
        if (!sessionRow)
            return undefined;
        return this.loadCheckpointForSession(sessionRow);
    }
    async loadCheckpointForSession(sessionRow) {
        const cpRows = await this.request(this.checkpointsTable, `session_id=eq.${encodeURIComponent(sessionRow.id)}&order=seq.desc&limit=1&select=*`);
        const cpRow = cpRows?.[0];
        if (!cpRow)
            return undefined;
        return {
            session: rowToSessionSummary(sessionRow),
            checkpoint: supabaseRowToCheckpoint(cpRow),
        };
    }
    async list(limit = 20) {
        const rows = await this.request(this.sessionsTable, `parent_id=is.null&order=updated_at.desc&limit=${limit}&select=*`);
        return (rows ?? []).map(rowToSessionSummary);
    }
    async renameDevice(deviceId, newName, oldName) {
        const trimmed = newName.trim();
        const prev = oldName?.trim();
        const originFilter = prev
            ? `or=(origin_device_id.eq.${encodeURIComponent(deviceId)},origin_device_name.eq.${encodeURIComponent(prev)})`
            : `origin_device_id=eq.${encodeURIComponent(deviceId)}`;
        const lastFilter = prev
            ? `or=(last_device_id.eq.${encodeURIComponent(deviceId)},last_device_name.eq.${encodeURIComponent(prev)})`
            : `last_device_id=eq.${encodeURIComponent(deviceId)}`;
        const cpFilter = prev
            ? `or=(device_id.eq.${encodeURIComponent(deviceId)},device_name.eq.${encodeURIComponent(prev)})`
            : `device_id=eq.${encodeURIComponent(deviceId)}`;
        const updatedOrigin = await this.request(this.sessionsTable, `${originFilter}&select=id`, {
            method: 'PATCH',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify({ origin_device_name: trimmed }),
        });
        const updatedLast = await this.request(this.sessionsTable, `${lastFilter}&select=id`, {
            method: 'PATCH',
            headers: { Prefer: 'return=representation' },
            body: JSON.stringify({ last_device_name: trimmed }),
        });
        await this.request(this.checkpointsTable, cpFilter, {
            method: 'PATCH',
            headers: { Prefer: 'return=minimal' },
            body: JSON.stringify({ device_name: trimmed }),
        });
        const ids = new Set([
            ...(updatedOrigin ?? []).map((r) => r.id),
            ...(updatedLast ?? []).map((r) => r.id),
        ]);
        return ids.size;
    }
    async delete(sessionId) {
        await this.request(this.sessionsTable, `id=eq.${encodeURIComponent(sessionId)}`, {
            method: 'DELETE',
        });
    }
    close() {
        return Promise.resolve();
    }
}
// ---------------------------------------------------------------------------
// Composite store (Local SQLite primary + Remote Supabase mirror)
// ---------------------------------------------------------------------------
export class CompositeCheckpointStore {
    local;
    remote;
    constructor(local, remote) {
        this.local = local;
        this.remote = remote;
    }
    async save(input) {
        const meta = await this.local.save(input);
        try {
            await this.remote.saveWithMeta(input, meta);
        }
        catch (error) {
            agentLogger.warn({ error: String(error), sessionId: input.sessionId, seq: meta.seq }, '[checkpoints] remote Supabase save failed; local SQLite checkpoint succeeded');
        }
        return meta;
    }
    async load(sessionIdOrPrefix) {
        const [localLoaded, remoteLoaded] = await Promise.all([
            this.local.load(sessionIdOrPrefix),
            this.remote.load(sessionIdOrPrefix).catch((error) => {
                agentLogger.warn({ error: String(error), sessionIdOrPrefix }, '[checkpoints] remote Supabase load failed; using local SQLite');
                return undefined;
            }),
        ]);
        if (remoteLoaded &&
            (!localLoaded || remoteLoaded.checkpoint.seq >= localLoaded.checkpoint.seq)) {
            this.local.cacheLoadedSessionSync(remoteLoaded);
            return remoteLoaded;
        }
        return localLoaded;
    }
    async loadLatest() {
        const [localLoaded, remoteLoaded] = await Promise.all([
            this.local.loadLatest(),
            this.remote.loadLatest().catch((error) => {
                agentLogger.warn({ error: String(error) }, '[checkpoints] remote Supabase loadLatest failed; using local SQLite');
                return undefined;
            }),
        ]);
        if (remoteLoaded &&
            (!localLoaded || remoteLoaded.session.updatedAt >= localLoaded.session.updatedAt)) {
            this.local.cacheLoadedSessionSync(remoteLoaded);
            return remoteLoaded;
        }
        return localLoaded;
    }
    async list(limit = 20) {
        const [localList, remoteList] = await Promise.all([
            this.local.list(limit),
            this.remote.list(limit).catch((error) => {
                agentLogger.warn({ error: String(error) }, '[checkpoints] remote Supabase list failed; using local SQLite');
                return [];
            }),
        ]);
        const merged = new Map();
        for (const item of localList)
            merged.set(item.id, item);
        for (const item of remoteList) {
            const existing = merged.get(item.id);
            if (!existing || item.lastSeq > existing.lastSeq || item.updatedAt > existing.updatedAt) {
                merged.set(item.id, item);
            }
        }
        return [...merged.values()]
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .slice(0, limit);
    }
    async renameDevice(deviceId, newName, oldName) {
        const localCount = await this.local.renameDevice(deviceId, newName, oldName);
        let remoteCount = 0;
        try {
            remoteCount = await this.remote.renameDevice(deviceId, newName, oldName);
        }
        catch (error) {
            agentLogger.warn({ error: String(error), deviceId, newName }, '[checkpoints] remote Supabase device rename failed; local SQLite updated');
        }
        return Math.max(localCount, remoteCount);
    }
    async reconcileOrphaned() {
        return this.local.reconcileOrphaned();
    }
    async delete(sessionId) {
        await this.local.delete(sessionId);
        try {
            await this.remote.delete(sessionId);
        }
        catch (error) {
            agentLogger.warn({ error: String(error), sessionId }, '[checkpoints] remote Supabase delete failed; local SQLite deleted');
        }
    }
    async close() {
        await this.local.close();
        await this.remote.close();
    }
}
/**
 * Create the configured checkpoint store from settings, or undefined when
 * `checkpoints.enabled` is false.
 */
export function createCheckpointStore(settings, options = {}) {
    if (!settings.checkpoints.enabled)
        return undefined;
    const sqlitePath = options.sqlitePath ?? getSqliteCheckpointPath(settings);
    let local;
    try {
        local = new SqliteCheckpointStore(sqlitePath);
    }
    catch (error) {
        agentLogger.warn({ error: String(error), sqlitePath }, '[checkpoints] could not open SQLite file; falling back to in-memory store');
        local = new SqliteCheckpointStore(':memory:');
    }
    const supabaseConfig = getSupabaseCheckpointConfig(settings);
    if (!supabaseConfig)
        return local;
    const remote = new SupabaseCheckpointStore(supabaseConfig, { fetchFn: options.fetchFn });
    return new CompositeCheckpointStore(local, remote);
}
//# sourceMappingURL=checkpoints.js.map
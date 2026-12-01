import type { Message } from '@ag-ui/core';
import { type AppSettings, type DeviceConfig, type SupabaseCredentials } from '../config/index.js';
import { type ChatMessage } from '../core/index.js';
export type SessionStatus = 'idle' | 'running' | 'waiting_approval' | 'failed' | 'closed';
/**
 * Granularity of a saved checkpoint:
 * - Phase 1 (between-turn): `turn_start`, `turn_end`
 * - Phase 2 (mid-turn): `step_assistant`, `step_tools`, `interrupt`
 */
export type CheckpointKind = 'turn_start' | 'step_assistant' | 'step_tools' | 'interrupt' | 'turn_end';
export interface SessionSummary {
    id: string;
    parentId?: string;
    title: string;
    status: SessionStatus;
    originDeviceId: string;
    originDeviceName: string;
    lastDeviceId: string;
    lastDeviceName: string;
    lastSeq: number;
    createdAt: string;
    updatedAt: string;
}
export interface PendingInterrupt {
    interruptId: string;
    toolCallId: string;
    tool: string;
    args: unknown;
    argsDigest?: string;
    description: string;
    /** External approval/decision ID when backed by an ApprovalBroker / DB row. */
    approvalId?: string;
}
export interface PendingCheckpointState {
    interrupts: PendingInterrupt[];
    completedResults: Array<{
        toolCallId: string;
        toolName: string;
        output: string;
        ok: boolean;
        error?: string;
        quarantined?: boolean;
        declined?: boolean;
        malformed?: boolean;
        durationMs: number;
    }>;
    committed: boolean;
    turnStartSeq?: number;
    [key: string]: unknown;
}
export interface ReconciledSession {
    sessionId: string;
    previousStatus: SessionStatus;
    newStatus: SessionStatus;
    committed: boolean;
    reason: string;
}
export interface CheckpointRecord {
    sessionId: string;
    seq: number;
    kind: CheckpointKind;
    deviceId: string;
    deviceName: string;
    committed: boolean;
    turnStartSeq: number;
    transcript: ChatMessage[];
    thread: Message[];
    pending?: PendingCheckpointState | Record<string, unknown>;
    createdAt: string;
}
export interface SaveCheckpointInput {
    sessionId: string;
    parentId?: string;
    title?: string;
    status: SessionStatus;
    kind: CheckpointKind;
    device: DeviceConfig;
    committed?: boolean;
    /**
     * The sequence number of the checkpoint that opened the current turn.
     * When omitted on `turn_start`, the new checkpoint's own `seq` is used.
     */
    turnStartSeq?: number;
    transcript: readonly ChatMessage[];
    thread: readonly Message[];
    pending?: PendingCheckpointState | Record<string, unknown>;
}
export interface SavedCheckpointMeta {
    seq: number;
    turnStartSeq: number;
}
export interface LoadedSession {
    session: SessionSummary;
    checkpoint: CheckpointRecord;
}
export interface CheckpointStore {
    /** Save a checkpoint snapshot and upsert its session summary. */
    save(input: SaveCheckpointInput): Promise<SavedCheckpointMeta>;
    /**
     * Load a session and its latest checkpoint by exact ID or unambiguous prefix.
     * Returns undefined when no session matches.
     */
    load(sessionIdOrPrefix: string): Promise<LoadedSession | undefined>;
    /** Load the most recently updated top-level session, if any. */
    loadLatest(): Promise<LoadedSession | undefined>;
    /** List top-level sessions, ordered by most recently updated first. */
    list(limit?: number): Promise<SessionSummary[]>;
    /**
     * Backfill `newName` across all historical sessions and checkpoints created
     * or updated by `deviceId` (or matching `oldName`). Returns the number of
     * sessions updated.
     */
    renameDevice(deviceId: string, newName: string, oldName?: string): Promise<number>;
    /**
     * Reconcile sessions left in `status: 'running'` after a process crash/restart.
     * Marks committed sessions as `failed` and uncommitted sessions as `idle` (interrupted)
     * without silently re-running writes.
     */
    reconcileOrphaned?(): Promise<ReconciledSession[]>;
    /** Remove a session and all of its checkpoints. */
    delete(sessionId: string): Promise<void>;
    close(): Promise<void>;
}
/** Derive a concise one-line session title from the first user message. */
export declare function deriveSessionTitle(transcript: readonly ChatMessage[], fallback?: string): string;
export declare class SqliteCheckpointStore implements CheckpointStore {
    readonly filePath: string;
    private readonly db;
    private readonly folds;
    private closed;
    constructor(filePath?: string);
    private initSchema;
    /** A session's stored records, oldest first, as stored. */
    private storedRecords;
    save(input: SaveCheckpointInput): Promise<SavedCheckpointMeta>;
    saveSync(input: SaveCheckpointInput): SavedCheckpointMeta;
    /**
     * Cache a remote session and checkpoint locally so a remote session can be
     * inspected and continued even if connectivity drops later.
     */
    cacheLoadedSessionSync(loaded: LoadedSession): void;
    load(sessionIdOrPrefix: string): Promise<LoadedSession | undefined>;
    loadLatest(): Promise<LoadedSession | undefined>;
    private loadCheckpointForRow;
    list(limit?: number): Promise<SessionSummary[]>;
    renameDevice(deviceId: string, newName: string, oldName?: string): Promise<number>;
    reconcileOrphaned(): Promise<ReconciledSession[]>;
    delete(sessionId: string): Promise<void>;
    /** Bytes a session's checkpoints occupy, for measuring how storage grows. */
    storedBytes(sessionId: string): number;
    close(): Promise<void>;
}
/**
 * Postgres DDL for the Supabase tables and indexes, following Supabase Postgres
 * best practices (`jsonb`, `timestamptz`, composite PK, FK indexes, and RLS).
 */
export declare function supabaseSchemaSql(tablePrefix?: string): string;
export declare class SupabaseCheckpointStore implements CheckpointStore {
    private readonly baseUrl;
    private readonly apiKey;
    private readonly sessionsTable;
    private readonly checkpointsTable;
    private readonly fetchFn;
    constructor(credentials: SupabaseCredentials, options?: {
        fetchFn?: typeof fetch;
    });
    private headers;
    private request;
    /**
     * Persist a checkpoint with an explicit `seq` and `turnStartSeq` (used by
     * `CompositeCheckpointStore` to mirror the local SQLite sequence) or compute
     * the next sequence from the remote session.
     */
    saveWithMeta(input: SaveCheckpointInput, meta?: SavedCheckpointMeta): Promise<SavedCheckpointMeta>;
    save(input: SaveCheckpointInput): Promise<SavedCheckpointMeta>;
    load(sessionIdOrPrefix: string): Promise<LoadedSession | undefined>;
    loadLatest(): Promise<LoadedSession | undefined>;
    private loadCheckpointForSession;
    list(limit?: number): Promise<SessionSummary[]>;
    renameDevice(deviceId: string, newName: string, oldName?: string): Promise<number>;
    delete(sessionId: string): Promise<void>;
    close(): Promise<void>;
}
export declare class CompositeCheckpointStore implements CheckpointStore {
    readonly local: SqliteCheckpointStore;
    readonly remote: SupabaseCheckpointStore;
    constructor(local: SqliteCheckpointStore, remote: SupabaseCheckpointStore);
    save(input: SaveCheckpointInput): Promise<SavedCheckpointMeta>;
    load(sessionIdOrPrefix: string): Promise<LoadedSession | undefined>;
    loadLatest(): Promise<LoadedSession | undefined>;
    list(limit?: number): Promise<SessionSummary[]>;
    renameDevice(deviceId: string, newName: string, oldName?: string): Promise<number>;
    reconcileOrphaned(): Promise<ReconciledSession[]>;
    delete(sessionId: string): Promise<void>;
    close(): Promise<void>;
}
/**
 * Create the configured checkpoint store from settings, or undefined when
 * `checkpoints.enabled` is false.
 */
export declare function createCheckpointStore(settings: AppSettings, options?: {
    sqlitePath?: string;
    fetchFn?: typeof fetch;
}): CheckpointStore | undefined;
//# sourceMappingURL=checkpoints.d.ts.map
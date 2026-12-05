import type { AGUIEvent } from '@ag-ui/core';
import type { z } from 'zod';
import { type AppSettings } from '../config/index.js';
import { type AgentLogger, type AgentTool, type ModelRouteChain, type RouteRef, type Screener, type TraceFilter } from '../core/index.js';
import { McpManager } from '../mcp/index.js';
import { type CheckpointStore, type SessionSummary } from './checkpoints.js';
import { type PermissionRules } from './permissions.js';
import { type AgentProfile } from './profile.js';
import { type ReferenceRegistry } from './references.js';
import { Session } from './session.js';
export interface ResumedSession {
    session: Session;
    summary: SessionSummary;
    /** True when the session's last checkpoint was written on a different device. */
    isRemote: boolean;
}
export interface ListedSession extends SessionSummary {
    /** True when the session's last checkpoint was written on a different device. */
    isRemote: boolean;
}
export interface CreateHarnessOptions {
    /** Override the checkpoint store, or pass null to disable persistence. */
    checkpointStore?: CheckpointStore | null;
    /** Optional logger injected by host application (defaults to silent no-op). */
    logger?: AgentLogger;
    /** Override the model route chain directly instead of building from settings. */
    routes?: ModelRouteChain;
    /** Override the injection screener directly, or pass null to disable screening. */
    screener?: Screener | null;
    /** Override the harness base tool set (e.g. assistant tools instead of CLI built-ins). */
    baseTools?: AgentTool[];
    /** Inject an already-configured McpManager. */
    mcpManager?: McpManager;
    /** Process- or harness-level trace filter (e.g. privateSourceContext). */
    shouldTrace?: TraceFilter;
    /** Optional settings file path for diagnostic logs only. */
    settingsPath?: string;
    /**
     * The app's resolvers (./references.ts). A session whose opening message
     * was composed from references is saved without their content; resuming
     * it resolves them again through this.
     */
    references?: ReferenceRegistry;
}
/** Where a new session sits among the saved ones. */
export interface CreateSessionOptions {
    /** The session's id, for a host that keeps its own record of it. A fresh UUID by default. */
    threadId?: string;
    /** The session this one belongs to: saved under it, and left out of the top-level list. */
    parentId?: string;
}
export interface Harness {
    settings: AppSettings;
    /** The routes the agent tries, in order: `settings.routes` less any that were skipped. */
    routes: RouteRef[];
    /** Problems that did not stop startup: skipped routes, MCP servers that failed to connect. */
    warnings: string[];
    /** Durable checkpoint store when `settings.checkpoints.enabled` is true. */
    checkpoints?: CheckpointStore;
    /**
     * A new conversation with an agent of `profile`; the default profile is
     * the CLI's agent. With `canSpawn`, the agent also holds the subagent
     * tools and can start child sessions, which never can themselves; each
     * child that finishes starts a turn with its result (Session.onAutoTurn).
     */
    createSession(profile?: AgentProfile, options?: CreateSessionOptions): Session;
    /**
     * One prompt in, one object matching `schema` out, from an agent of
     * `profile` (the default profile when omitted). No conversation is kept,
     * and `canSpawn` does not apply. The standing approval rules answer its
     * writes first; what they leave at ask goes to the profile's `approve`,
     * and with none it is declined, since nobody is there to ask. `onEvent`
     * gets the run as the AG-UI events of one turn, as a session's `send` does.
     */
    runStructured<S extends z.ZodType>(prompt: string, schema: S, options?: {
        profile?: AgentProfile;
        signal?: AbortSignal;
        onEvent?: (event: AGUIEvent) => void;
    }): Promise<z.infer<S>>;
    /**
     * Resume a saved conversation by ID/prefix, or the most recent one when
     * omitted. Reports whether the session was last run on a remote device.
     */
    resumeSession(sessionIdOrPrefix?: string, profile?: AgentProfile): Promise<ResumedSession>;
    /** List saved top-level sessions, newest first, marking which ran on a remote device. */
    listSessions(limit?: number): Promise<ListedSession[]>;
    /**
     * Update this machine's device name in memory and backfill historical
     * session and checkpoint records for this device ID.
     */
    setDeviceName(name: string): Promise<number>;
    /**
     * Replace the person's standing rules (`settings.approvals.rules`), live
     * for every session at its next write. Saving them is the caller's: the
     * harness never writes a settings file.
     */
    setApprovalRules(rules: PermissionRules): void;
    close(): Promise<void>;
}
export declare function createHarness(settings: AppSettings, options?: CreateHarnessOptions): Promise<Harness>;
//# sourceMappingURL=factory.d.ts.map
import { type AgentTool } from '../core/index.js';
import type { Background, Session } from './session.js';
import { type ToolGroup } from './toolGroups.js';
export type SubagentStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export interface Subagent {
    id: string;
    name: string;
    task: string;
    tools: string[];
    status: SubagentStatus;
    startedAt?: number;
    endedAt?: number;
    answer?: string;
    error?: string;
    /** The tool it is running now, if any. */
    current?: string;
    steps: number;
    session: Session;
    controller: AbortController;
    /** Settles when it has finished, however it finished. */
    settled: Promise<void>;
    /** The last summary, and how much transcript it covered. */
    summary?: {
        covers: number;
        text: string;
    };
    /** Messages from the parent, sent once the turn it is on ends. */
    inbox: string[];
}
export interface SpawnSubagentOptions {
    /** Individual tool names to grant (resolved across parent's held tools AND parent's toolGroups). */
    tools?: string[];
    /** Subset of parent's toolGroup names to grant via a scoped `open_tool_group` opener. */
    groups?: string[];
    /** Strip all write tools from this child (always forced true if parent is readOnly). */
    readOnly?: boolean;
}
export interface SubagentChildSessionOptions {
    readOnly: boolean;
    subagentId: string;
}
export interface SubagentManagerOptions {
    /** The tools a child may be given: the parent's held tools (without subagent tools). */
    tools: AgentTool[];
    /** The parent's tool groups, so children can request member tools or group subsets monotonically. */
    toolGroups?: readonly ToolGroup[];
    /** Whether the parent is read-only (enforces monotonic attenuation: children can never get writes). */
    readOnly?: boolean;
    /** Optional concurrency limit for this manager (defaults to 2). */
    maxRunning?: number;
    /** A fresh session for a child holding these tools. */
    createSession: (name: string, tools: AgentTool[], options?: SubagentChildSessionOptions) => Session;
    /** Write a summary of a child's work from its task and transcript. */
    summarize: (task: string, transcript: string, signal: AbortSignal) => Promise<string>;
}
export declare class SubagentManager implements Background {
    private readonly options;
    private readonly children;
    private readonly queue;
    private running;
    private next;
    /** Children that resolved, done or failed, whose message the parent has not had yet. */
    private readonly resolved;
    private newsListener;
    constructor(options: SubagentManagerOptions);
    spawn(name: string, task: string, spec?: string[] | SpawnSubagentOptions): Subagent;
    /**
     * Send a child a message. One still at work reads it once its current
     * turn ends; one that has finished, however it finished, takes it up as a
     * new turn of the same conversation.
     */
    message(id: string, text: string): Subagent;
    /** A child queued or running on this task already: a repeat spawn gets it, not a second one. */
    underWay(task: string): Subagent | undefined;
    get(id: string): Subagent;
    /** Every child this session has started, oldest first. */
    private all;
    cancel(id: string): Subagent;
    /** Stop every child not yet finished: the session is going away. */
    close(): void;
    /**
     * The resolution of each child that resolved since the last call, as a
     * message for the parent. A cancelled child sends none: only the parent
     * cancels one.
     */
    takeNews(): string | undefined;
    onNews(listener: () => void): void;
    /**
     * Where the children stand, while any is queued or running, for each
     * parent message: those at work in full, with their task, so the model
     * sees what is covered; those finished in a line, their outcome having
     * come as a message.
     */
    status(): string | undefined;
    /** Settles once every child has finished, including any a message restarts meanwhile. */
    idle(): Promise<void>;
    /**
     * A model-written summary, reused while the transcript has not grown.
     * Stops with `signal`.
     */
    summary(id: string, signal: AbortSignal): Promise<string>;
    transcript(id: string, from: number, count: number): {
        entries: string[];
        total: number;
    };
    /** The tools a parent's model drives its children with. */
    tools(): AgentTool[];
    /** Queue a run of `text`, from a fresh start. */
    private start;
    /**
     * Resolve true once a running slot is this child's, or false if it was
     * cancelled while it queued.
     */
    private whenFree;
    /** Run `text` as a turn, then each message that arrived meanwhile, on one slot. */
    private run;
    private release;
}
//# sourceMappingURL=subagents.d.ts.map
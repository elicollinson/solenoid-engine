/**
 * Session
 *
 * One conversation with the agent, spoken in AG-UI. Holds two records of it
 * between turns:
 *
 * - the model's transcript, including the provider-native assistant payloads
 *   and tool results the next turn must replay;
 * - the AG-UI thread a client draws, kept with the same reducer a client
 *   uses (./ag-ui/reducer.ts), so a snapshot the session sends is exactly
 *   what the client would have built.
 *
 * Each user message is sent as operator text. A write that needs approval
 * ends the AG-UI run with an interrupt; `resume` answers it, and the turn
 * carries on in a new run.
 *
 * Turns run one at a time: a send while one is running waits its turn. A
 * session with background work (its subagents) also starts turns itself,
 * when that work has news: see `onAutoTurn`. While the work runs, the
 * model's copy of each opening message ends with its status.
 */
import type { AGUIEvent, Message, ResumeEntry } from '@ag-ui/core';
import type { ToolVerdict } from '@elicollinson/solenoid-security';
import { type Agent, type ApprovalHandler, type ApprovalRequest, type ChatMessage, type ToolSettledInfo } from '../core/index.js';
import { type EncoderSink, TurnEncoder } from './ag-ui/encoder.js';
import type { CheckpointKind, PendingCheckpointState, PendingInterrupt, SavedCheckpointMeta, SessionStatus } from './checkpoints.js';
import { type SkillCatalogRuntime } from './skills.js';
import type { ToolGroup } from './toolGroups.js';
/** The interrupt reason for a write waiting on a person. */
export declare const APPROVAL_REASON = "tool_approval";
export interface SendOptions {
    /** Every AG-UI event of the turn, in order. */
    onEvent: (event: AGUIEvent) => void;
    signal?: AbortSignal;
    /**
     * Who wrote the message, for the injection screen. A person typing to
     * their own agent by default; `agent` for a task one agent hands another.
     */
    origin?: 'operator' | 'agent';
}
export interface ExternalTurnToolCall {
    id?: string;
    name: string;
    args: unknown;
    output: string;
    ok?: boolean;
    durationMs?: number;
    kind?: 'read' | 'write';
}
export interface ExternalTurnInput {
    userText?: string;
    assistantText?: string;
    toolCalls?: ExternalTurnToolCall[];
    /** Provenance stamped into `metadata.solenoid.source` (e.g. 'voice', 'deferred_settlement'). */
    source: 'voice' | 'deferred_settlement' | 'external';
    model?: string;
    /**
     * Whether external tool outputs were already screened. Defaults to `false` for voice
     * so unscreened voice tool results are never falsely marked screened.
     */
    screened?: boolean;
    timestamp?: string;
}
export interface SessionCheckpointer {
    save(input: {
        status: SessionStatus;
        kind: CheckpointKind;
        committed?: boolean;
        turnStartSeq?: number;
        transcript: readonly ChatMessage[];
        thread: readonly Message[];
        pending?: PendingCheckpointState | Record<string, unknown>;
    }): Promise<SavedCheckpointMeta>;
    clear?(): Promise<void>;
}
export interface SessionOptions {
    /**
     * Conversation thread ID. Defaults to a fresh UUID; set when resuming a
     * saved session from a checkpoint.
     */
    threadId?: string;
    /** Prior model transcript when resuming a saved session. */
    initialTranscript?: readonly ChatMessage[];
    /** Prior AG-UI message thread when resuming a saved session. */
    initialThread?: readonly Message[];
    /** Restored pending interrupt state when resuming from a Phase 2 `interrupt` checkpoint. */
    initialPending?: PendingCheckpointState;
    /** Restored committed flag when resuming from a Phase 2 `interrupt` checkpoint. */
    initialCommitted?: boolean;
    /** Optional durable checkpointer called at turn (and step) boundaries. */
    checkpoint?: SessionCheckpointer;
    /**
     * Who is asked about a write. By default each ask ends the AG-UI run with
     * an interrupt for the client to answer with `resume`; with nobody there to
     * answer (an unattended CLI run, a subagent) pass a handler instead, such
     * as `declineUnattended`.
     */
    approve?: ApprovalHandler;
    /**
     * What stands in front of whoever is asked: given that asker (`approve`,
     * else the interrupt), returns the handler the run uses. Wrap the asker,
     * never drop it. The harness puts its standing rules here
     * (./permissions.ts); to change who is asked, set `approve`.
     */
    policy?: (ask: ApprovalHandler) => ApprovalHandler;
    /** Ephemeral per-turn context appended to latest user message (KV-cache friendly). */
    turnContext?: () => string | undefined;
    /** Optional runtime skill catalog enabling direct `/<skill-name>` slash invocation. */
    skillRuntime?: SkillCatalogRuntime;
    /** Profile's permitted tool groups, used to include paired briefings on `/<skill-name>`. */
    toolGroups?: readonly ToolGroup[];
    /** Hook fired when a tool settles. */
    onToolSettled?: (info: ToolSettledInfo) => void | Promise<void>;
    /** Called once by `close`, for whatever the session holds (its subagents). */
    onClose?: () => void;
    /** Work running beside the conversation that the model should hear about. */
    background?: Background;
}
/** Work a session runs beside the conversation: its subagents. */
export interface Background {
    /**
     * What has happened that the model has not been told yet (subagents that
     * finished), taken once: a later call does not return it again.
     * Undefined when there is none.
     */
    takeNews(): string | undefined;
    /** Settles once no work is left that could make news. */
    idle(): Promise<void>;
    /** Call `listener` whenever there may be news. */
    onNews(listener: () => void): void;
    /**
     * Where the work stands, while any runs: added to the model's copy of
     * every message that opens a turn, so its picture stays current.
     */
    status(): string | undefined;
}
type OpeningRole = 'user' | 'developer';
/**
 * A turn the session starts itself, for its client to run as it runs
 * `send`: with its own event handler and stop signal. Call it straight away.
 */
export type AutoTurn = (options: Omit<SendOptions, 'origin'>) => Promise<string>;
/** An approval policy for a session nobody is attending: decline every write, saying so. */
export declare function declineUnattended(request: ApprovalRequest): ToolVerdict;
/**
 * The answer to an approval interrupt: allowed, declined by the person, or
 * left unanswered because nobody is there to ask (an unattended run).
 */
export declare function approvalAnswer(interruptId: string, answer: 'allow' | 'decline' | 'unattended'): ResumeEntry;
/**
 * One agent run as an AG-UI turn: open it with `opening`, hand `run` the
 * encoder to feed the agent's events to, and end the stream the way the run
 * ended (answered, stopped or failed). The run's error is rethrown once the
 * stream has reported it.
 */
export declare function encodeTurn<T>(threadId: string, sink: EncoderSink, opening: {
    text: string;
    role: OpeningRole;
}, run: (encoder: TurnEncoder) => Promise<T>): Promise<T>;
export declare class Session {
    private readonly agent;
    private readonly options;
    readonly threadId: string;
    private transcript;
    private thread;
    private readonly pending;
    private readonly activeInterrupts;
    private restoredPending;
    private restoredCommitted;
    private closed;
    /**
     * Settles once the turn running now has ended and any news turn after it
     * has started; undefined while no turn runs.
     */
    private running;
    private autoTurn;
    constructor(agent: Agent, options?: SessionOptions);
    /** Names of every tool this session's agent can call: those it holds, then those in its groups. */
    get toolNames(): string[];
    /** Release what the session holds. Once only. */
    close(): void;
    /**
     * Run turns the session starts itself: when its background work has news
     * and no turn is running, `handler` is called with the turn to run.
     * Without a handler, news waits until one is set.
     * Returns the call that removes the handler.
     */
    onAutoTurn(handler: (turn: AutoTurn) => void): () => void;
    /**
     * Settles once the session has nothing left to do: no turn running, no
     * background work, and no news waiting for a turn.
     */
    idle(): Promise<void>;
    /**
     * There may be news: start a turn for it, unless one is running, whose
     * end looks again.
     */
    private notify;
    /** The AG-UI thread so far. */
    get messages(): readonly Message[];
    /** The model's conversation transcript so far. */
    get transcriptMessages(): readonly ChatMessage[];
    /**
     * Run one turn. Resolves once the agent has answered, across any
     * interrupts in between; rejects with the error that ended it, after the
     * stream has reported it (RUN_ERROR, or a cancelled RUN_FINISHED).
     */
    send(text: string, options: SendOptions): Promise<string>;
    private run;
    private turn;
    private saveCheckpoint;
    /** Pending interrupts: both live active interrupts and any restored from a durable checkpoint. */
    get pendingInterrupts(): readonly PendingInterrupt[];
    /**
     * Append an externally-produced turn (e.g. Gemini Live voice or deferred subagent
     * write settlement) serialized behind the session's turn queue and persisted via
     * checkpoint with `metadata.solenoid.source`.
     */
    appendExternalTurn(input: ExternalTurnInput): Promise<void>;
    private commitExternalTurn;
    /**
     * Continue a session that was resumed from a durable Phase 2 `interrupt` checkpoint
     * after a process restart (no in-memory waiter exists).
     */
    continueFromInterrupt(entries: ResumeEntry[], options: SendOptions): Promise<string>;
    private runContinuedInterrupt;
    /** Answer interrupts the last run ended on. Each opens the run that continues it. */
    resume(entries: ResumeEntry[]): void;
    clear(): void;
    /**
     * A write waiting on a person: persist a durable interrupt checkpoint, end the
     * AG-UI run with an interrupt, and hold the agent's call until `resume` answers
     * it or the turn is stopped.
     */
    private interrupt;
}
export {};
//# sourceMappingURL=session.d.ts.map
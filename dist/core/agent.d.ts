/**
 * Agent
 *
 * A framework-free agent loop: call the model, run the tools it asks for,
 * feed the results back, repeat until it answers. Around that loop:
 *
 * - Model routes: an ordered fallback chain. A failed attempt (a provider
 *   error, or a stalled server: see ./stall.ts) replays the task from its
 *   original input on the next route.
 * - Transient provider errors back off and retry; truncated or empty turns
 *   are continued; a refusal fails the attempt.
 * - Optional structured output: a zod schema becomes a `submit_result` tool,
 *   validated with repair feedback.
 * - Cancellation: one AbortSignal reaches every model call, tool call and wait.
 * - Approvals: a write tool runs only after the run's approval handler allows it.
 * - Injection screening of untrusted text (input messages and the results of
 *   tools that reach the world), through solenoid-security.
 * - Streaming: every delta, turn, tool call and retry is reported as an
 *   `AgentEvent` while the run is in progress.
 *
 * Ported from Solenoid-Assistant src/core/rawAgent.ts. Differences: the loop
 * streams events; nothing is read from the environment (screening, logging
 * and approvals are all injected); tool groups and the two-stage structured
 * strategy were left behind; a run returns its transcript so a caller can
 * hold a multi-turn conversation.
 */
import { type ScreeningResult, type TextInput, type ToolVerdict } from '@elicollinson/solenoid-security';
import { z } from 'zod';
import type { AgentEvent, ToolOutcome } from './events.js';
import { type ChatMessage, type ModelRouteChain, type ThinkLevel } from './providers.js';
import type { Reviewer } from './reviewer.js';
import { type AgentTool, type AgentToolKind, type ApprovalHandler, type FunctionToolDefinition } from './tools.js';
import { type TraceFilter } from './tracing.js';
/**
 * Model calls per attempt. The last one is offered no tools, so a model that
 * keeps calling them (redrawing a chart it cannot see, say) has to answer
 * with what it has instead of looping until someone interrupts it.
 */
export declare const DEFAULT_MAX_TURNS = 25;
/** What the model is told before its last turn of a run, when it holds no tools. */
export declare const LAST_TURN_NOTICE = "This is your last turn and no tools are available. Answer now from what you already have, and say plainly what you could not finish.";
/** `security.screen` from solenoid-security, or anything with its contract. */
export type Screener = (input: TextInput) => Promise<ScreeningResult>;
export interface AgentLogger {
    info(obj: object, msg?: string): void;
    warn(obj: object, msg?: string): void;
}
export interface ToolSettledInfo {
    toolCallId: string;
    tool: string;
    kind: AgentToolKind;
    args: unknown;
    outcome: ToolOutcome;
    durationMs: number;
    /** True when a write tool's response was quarantined after execution. */
    responseQuarantined?: boolean;
    /** True when this call passed through an approval gate and was approved. */
    wasApproved?: boolean;
}
export interface StepCheckpointEvent {
    kind: 'step_assistant' | 'step_tools';
    messages: readonly ChatMessage[];
    committed: boolean;
}
export interface ResumeStepOptions {
    /** Pre-answered verdict for a specific tool call when resuming a crash-interrupted step. */
    toolCallId: string;
    verdict: ToolVerdict;
    /** Tool calls earlier in the same assistant step that already completed before the interrupt. */
    completedResults?: ReadonlyArray<{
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
    /** Whether a write already ran in this turn before the interrupt. */
    committed?: boolean;
}
export interface AgentOptions {
    /** Ordered, non-empty provider/model chain. A failed attempt advances one route. */
    routes: ModelRouteChain;
    systemPrompt?: string;
    tools?: AgentTool[];
    reviewers?: Reviewer[];
    think?: ThinkLevel;
    /** Model calls per attempt; the last is offered no tools. */
    maxTurns?: number;
    /** Name shown on the AGENT root span. */
    name?: string;
    /**
     * Screen input messages and tool results. Omit only where the
     * caller has decided there is nothing to screen; there is no default
     * detector because the core reads no configuration.
     */
    screen?: Screener;
    /**
     * How to handle flagged read-tool outputs: 'quarantine' replaces the output with
     * QUARANTINE_NOTICE and continues; 'abort' throws immediately (e.g. log-monitor).
     * Defaults to 'quarantine'.
     */
    onToolOutputInjection?: 'quarantine' | 'abort';
    /**
     * When true (default), a flagged or scanner-failed output from a `write` tool throws
     * immediately instead of feeding QUARANTINE_NOTICE back (preventing duplicate writes).
     */
    abortOnWriteQuarantine?: boolean;
    /** Per-agent trace suppression predicate (e.g. privateSourceContext). */
    shouldTrace?: TraceFilter;
    /**
     * Ephemeral per-turn context appended to the latest user message (never mutating
     * message[0] system prompt, preserving KV-cache prefix stability) and stripped
     * from the persisted transcript.
     */
    turnContext?: () => string | undefined;
    /** Hook fired after a tool call settles (ok, failed, or responseQuarantined). */
    onToolSettled?: (info: ToolSettledInfo) => void | Promise<void>;
    /** Which tools that reach the world stop and ask. Defaults to every write. Internal tools never ask. */
    requiresApproval?: (tool: AgentTool) => boolean;
    logger?: AgentLogger;
}
export interface RunOptions {
    signal?: AbortSignal;
    onEvent?: (event: AgentEvent) => void;
    /**
     * Asked before every tool `requiresApproval` selects. Falls back to the
     * ambient gate from solenoid-security's `withToolGate`; with neither, the
     * call proceeds, as there is nobody to ask.
     */
    approve?: ApprovalHandler;
    /** Override/provide ephemeral per-turn context for this run. */
    turnContext?: string | (() => string | undefined);
    /** Phase 2 mid-turn checkpoint callback invoked after assistant and tool steps. */
    onStepCheckpoint?: (event: StepCheckpointEvent) => void | Promise<void>;
    /** Per-run hook fired after a tool call settles. */
    onToolSettled?: (info: ToolSettledInfo) => void | Promise<void>;
    /** Per-run trace filter override. */
    shouldTrace?: TraceFilter;
    /** Resume a crash-interrupted assistant tool step from a saved interrupt checkpoint. */
    resumeStep?: ResumeStepOptions;
    /**
     * With a schema: how many results that fail it are sent back for repair
     * before the run fails. Unlimited by default, so only `maxTurns` bounds it.
     */
    schemaRepairs?: number;
}
export interface RunResult<T = string> {
    output: T;
    /**
     * The full transcript after the run: the input messages (marked screened)
     * plus every assistant turn and tool result the successful attempt added.
     * Pass it back with the next user message to continue the conversation.
     */
    messages: ChatMessage[];
    /** Which route completed the run. */
    routeIndex: number;
}
export declare class Agent {
    private readonly routes;
    private readonly systemPrompt?;
    private readonly tools;
    /** Tools a held tool can unlock (AgentTool.unlocks), offered once a transcript unlocks them. */
    private readonly unlockable;
    private readonly reviewers;
    private readonly think;
    private readonly maxTurns;
    private readonly name;
    private readonly screener?;
    private readonly onToolOutputInjection;
    private readonly abortOnWriteQuarantine;
    private readonly shouldTrace?;
    private readonly turnContext?;
    private readonly onToolSettled?;
    private readonly requiresApproval;
    private readonly log;
    constructor(opts: AgentOptions);
    /**
     * Hold `tool`, and register what it can unlock. Every name is checked here,
     * held or not.
     *
     * Names are claimed by identity: the same AgentTool object may be listed
     * again (unlockable by several holders, or held and unlockable at once) and
     * is registered, and offered, once. A different object under a name already
     * registered is refused, as is holding one object twice.
     */
    addTool(tool: AgentTool): this;
    /** `tool`'s name, once checked: a name registered to a different tool is refused. */
    private claim;
    addReviewer(reviewer: Reviewer): this;
    /** The held tools plus those `messages` unlocked, held first, unlocked in the order unlocked. */
    private turnTools;
    /** Every tool the model can be offered: those held from the start, then those they can unlock. */
    get toolDefinitions(): FunctionToolDefinition[];
    /** One prompt in, one answer out. */
    run(prompt: string, options?: RunOptions): Promise<string>;
    /** One prompt in, one schema-validated object out. */
    runStructured<S extends z.ZodType>(prompt: string, schema: S, options?: RunOptions): Promise<z.infer<S>>;
    /**
     * Run a transcript through the loop. Without a system message, the agent's
     * own system prompt is prepended.
     */
    runMessages(messages: ChatMessage[], options?: RunOptions): Promise<RunResult<string>>;
    runMessages<S extends z.ZodType>(messages: ChatMessage[], options: RunOptions & {
        schema: S;
    }): Promise<RunResult<z.infer<S>>>;
    private runTraced;
    private runAttempt;
    private loop;
    /** Run one tool call, reporting its start and end. Resolves to its outcome and duration. */
    private runToolCall;
    private settleTool;
    /**
     * Put a candidate to every reviewer, concurrently. Resolves to the combined
     * feedback of those that failed it, or undefined when all passed.
     */
    private reviewFeedback;
    private invokeTool;
    /**
     * Screen every input message the loop has not already seen, grouped by
     * declared origin so an injection split across two messages of the same
     * origin is still judged whole.
     */
    private screenInputs;
    /**
     * Returns true when a tool output must be quarantined. Throws on a block
     * verdict and on any failure to reach a verdict: a screen that cannot
     * answer is not a pass.
     */
    private screen;
}
//# sourceMappingURL=agent.d.ts.map
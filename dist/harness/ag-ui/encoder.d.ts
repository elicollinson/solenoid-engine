/**
 * AG-UI Encoder
 *
 * Turns the agent's own events (../../core/events.ts) into AG-UI 1.0 events
 * for one conversation turn. The core stays free of any UI protocol; this is
 * the one place that knows both.
 *
 * - Text and reasoning stream as TEXT_MESSAGE_* and REASONING_*; a model
 *   turn is a STEP.
 * - Tool calls are TOOL_CALL_START/ARGS/END when they start and
 *   TOOL_CALL_RESULT when they finish, with Solenoid's outcome fields (error,
 *   quarantined, declined) in the result's metadata.
 * - A display tool's content is an ACTIVITY_SNAPSHOT whose activityType names
 *   the component (../../display).
 * - A retry or a route change discards partial output, which AG-UI cannot
 *   retract event by event, so the encoder sends a MESSAGES_SNAPSHOT of what
 *   still stands.
 * - An approval ends the run with an interrupt outcome; answering it opens a
 *   new run that continues where the last one paused.
 */
import { type AGUIEvent, type Interrupt, type Message } from '@ag-ui/core';
import type { AgentEvent, RouteRef } from '../../core/index.js';
type GuardrailEvent = Extract<AgentEvent, {
    type: 'guardrail';
}>;
/** Custom event names, for what AG-UI has no event of its own for. */
export declare const CUSTOM_EVENTS: {
    readonly retry: "solenoid.retry";
    readonly routeAdvanced: "solenoid.route_advanced";
    readonly guardrail: "solenoid.guardrail";
};
/**
 * The `value` of each custom event: part of the contract, so built here
 * field by field rather than passing the core's own event through.
 */
export interface CustomEventValues {
    [CUSTOM_EVENTS.retry]: {
        error: string;
        delayMs: number;
    };
    [CUSTOM_EVENTS.routeAdvanced]: {
        from: RouteRef;
        to: RouteRef;
        error: string;
    };
    [CUSTOM_EVENTS.guardrail]: Pick<GuardrailEvent, 'boundary' | 'decision' | 'score'>;
}
export type CustomEventName = keyof CustomEventValues;
/** A CUSTOM event's value, typed by its name, or undefined for any other event. */
export declare function customValue<N extends CustomEventName>(event: AGUIEvent, name: N): CustomEventValues[N] | undefined;
export interface EncoderSink {
    /** Deliver one event. The session applies it to its thread before passing it on. */
    emit(event: AGUIEvent): void;
    /** The thread as it stands, for snapshots. */
    thread(): readonly Message[];
}
export declare class TurnEncoder {
    private readonly threadId;
    private readonly sink;
    private runId;
    /** Thread length after the person's message: a route change rolls back to here. */
    private turnStart;
    /** Thread length when the current model call began: a retry rolls back to here. */
    private stepStart;
    private step;
    private assistantId;
    private textOpen;
    private reasoningId;
    private route;
    private usage;
    /** Tool calls started and not yet answered: a run that ends leaves them "not run". */
    private readonly openCalls;
    constructor(threadId: string, sink: EncoderSink);
    /**
     * Open the turn's first run with the message that starts it: the person's,
     * or a `developer` message for a turn the harness starts itself (news of
     * a subagent that finished).
     */
    startTurn(opening: {
        id: string;
        text: string;
        role: 'user' | 'developer';
    }): void;
    /** Open a run: at the start of the turn, and again after each answered interrupt. */
    startRun(): void;
    handle(event: AgentEvent): void;
    /** End the run waiting on these interrupts. */
    pause(interrupts: Interrupt[]): void;
    /** End the run: it answered. */
    complete(): void;
    /** End the run: the person stopped it. */
    cancel(): void;
    /** End the run: it failed. */
    fail(message: string, code?: string): void;
    private finish;
    private usagePayload;
    private custom;
    /** Answer every call the run is ending without, so the thread says what happened to it. */
    private closeCalls;
    private snapshot;
    private closeReasoning;
    /** Close whatever the current model call left open. */
    private closeStep;
    private emit;
}
export {};
//# sourceMappingURL=encoder.d.ts.map
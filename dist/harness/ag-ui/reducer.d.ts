/**
 * AG-UI Reducer
 *
 * The client half of the contract: folds one AG-UI event into a thread of
 * AG-UI messages and returns the new thread. Pure and renderer-free, so the
 * terminal UI holds its conversation in React state with it, the session
 * tracks what it has sent with it, and a web client can use it unchanged.
 *
 * Messages an event does not touch keep their identity, which lets a
 * renderer skip them. Events that carry no message content (lifecycle,
 * steps, custom) leave the thread as it is.
 */
import { type AGUIEvent, type ToolCall as AgUiToolCall, type Message, type ToolMessage } from '@ag-ui/core';
/** Where Solenoid keeps its own fields in AG-UI metadata. */
export declare const SOLENOID_METADATA_KEY = "solenoid";
/**
 * What a tool result's metadata says beyond its content. `error` rides here
 * on TOOL_CALL_RESULT, which has no field for it, and lands on the tool
 * message's native `error`.
 */
export interface ToolResultMetadata {
    /** The plain failure message, when the call failed. */
    error?: string;
    /** The output was withheld because the injection screen flagged it. */
    quarantined?: boolean;
    /** No call was made: the person declined it. */
    declined?: boolean;
    /** No call was made: the tool does not exist, or the arguments failed its schema. */
    malformed?: boolean;
    durationMs?: number;
}
/** Solenoid's outcome fields on a TOOL_CALL_RESULT or a tool message; empty when it has none. */
export declare function resultMetadata(metadata: Record<string, unknown> | undefined): ToolResultMetadata;
export type ToolStatus = {
    status: 'running';
} | {
    status: 'completed';
} | {
    status: 'failed';
    reason: string;
};
/**
 * Where a tool call stands, from its result message (absent while it runs).
 * Shared so every client words an outcome the same way. A run that ends
 * answers its open calls itself; `finished` covers the one it cannot, a turn
 * stopped while paused on an approval, after its run had already ended.
 */
export declare function toolStatus(result: ToolMessage | undefined, { finished }?: {
    finished?: boolean;
}): ToolStatus;
/** A tool call in the thread. */
export declare function findToolCall(thread: readonly Message[], toolCallId: string): AgUiToolCall | undefined;
/** A tool call's arguments as an object; text that is not one comes back as `{ raw }`. */
export declare function parseToolArgs(json: string): Record<string, unknown>;
export declare function applyEvent(thread: readonly Message[], event: AGUIEvent): Message[];
//# sourceMappingURL=reducer.d.ts.map
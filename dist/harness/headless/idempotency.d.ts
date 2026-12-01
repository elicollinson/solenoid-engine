import type { AgentTool, ChatMessage } from '../../core/index.js';
import type { IdempotencyStore } from './types.js';
/** JSON with object keys in order, so equal values always read the same. */
export declare function canonicalJson(value: unknown): string;
/**
 * Where this call falls among the calls of the same tool with the same
 * arguments in the transcript, counting from one. The transcript already
 * holds the assistant turn that made the call.
 */
export declare function callPosition(messages: readonly ChatMessage[], toolCallId: string | undefined, tool: string, args: unknown): number;
export interface IdempotencyScope {
    /** What the run is a run of (a workflow). */
    scope: string;
    /** The run's own key within it. */
    runKey: string;
    /** The parent run, for the store's retention. */
    rootId: string;
}
export declare function idempotencyKey(scope: IdempotencyScope, tool: string, args: unknown, position: number): string;
/**
 * `tool`, answering a repeated write from the store. Anything but a write is
 * returned as it is. A result is kept only once the call has returned, so a
 * call that threw is made again.
 */
export declare function withIdempotency(tool: AgentTool, store: IdempotencyStore, scope: IdempotencyScope): AgentTool;
//# sourceMappingURL=idempotency.d.ts.map
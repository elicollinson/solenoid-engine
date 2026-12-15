/**
 * Idempotent writes
 *
 * A child that failed is run again from the start, and a turn cut off by a
 * restart is carried on from its last checkpoint. Either way a write it
 * already made may be asked for again. So in a headless run every write
 * carries a key, and a repeat answers with what the first call returned
 * instead of making the change twice.
 *
 * The key is built from what the run is a run of, the run's own key, the
 * tool, its arguments, and the call's position among identical calls. The
 * position is what lets a task that means to make the same call twice do so:
 * the second is a different write, and a retry's second matches it.
 */
import { createHash } from 'node:crypto';
import { positionOf } from './positions.js';
/** JSON with object keys in order, so equal values always read the same. */
export function canonicalJson(value) {
    if (value === null || typeof value !== 'object')
        return JSON.stringify(value) ?? 'null';
    if (Array.isArray(value))
        return `[${value.map(canonicalJson).join(',')}]`;
    const entries = Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}
/**
 * Where this call falls among the calls of the same tool with the same
 * arguments in the transcript, counting from one. The transcript already
 * holds the assistant turn that made the call.
 */
export function callPosition(messages, toolCallId, tool, args) {
    const wanted = canonicalJson(args);
    const calls = [];
    for (const message of messages) {
        for (const call of message.toolCalls ?? []) {
            calls.push({
                id: call.id,
                same: call.name === tool && canonicalJson(call.arguments) === wanted,
            });
        }
    }
    return positionOf(calls, toolCallId);
}
export function idempotencyKey(scope, tool, args, position) {
    return createHash('sha256')
        .update(canonicalJson([scope.scope, scope.runKey, tool, args, position]))
        .digest('hex');
}
/**
 * `tool`, answering a repeated write from the store. Anything but a write is
 * returned as it is. A result is kept only once the call has returned, so a
 * call that threw is made again.
 */
export function withIdempotency(tool, store, scope) {
    if (tool.kind !== 'write')
        return tool;
    const name = tool.definition.function.name;
    return {
        ...tool,
        execute: async (args, context) => {
            const key = idempotencyKey(scope, name, args, callPosition(context.messages, context.toolCallId, name, args));
            const stored = await store.get(key);
            if (stored) {
                // The change was made by an earlier attempt: this one must not be replayed either.
                context.commit();
                return stored.result;
            }
            const result = await tool.execute(args, context);
            await store.put(key, { result, tool: name, rootId: scope.rootId });
            return result;
        },
    };
}
//# sourceMappingURL=idempotency.js.map
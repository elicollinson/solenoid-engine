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
import { EventType, } from '@ag-ui/core';
/** Where Solenoid keeps its own fields in AG-UI metadata. */
export const SOLENOID_METADATA_KEY = 'solenoid';
/** Solenoid's outcome fields on a TOOL_CALL_RESULT or a tool message; empty when it has none. */
export function resultMetadata(metadata) {
    return metadata?.[SOLENOID_METADATA_KEY] ?? {};
}
/**
 * Where a tool call stands, from its result message (absent while it runs).
 * Shared so every client words an outcome the same way. A run that ends
 * answers its open calls itself; `finished` covers the one it cannot, a turn
 * stopped while paused on an approval, after its run had already ended.
 */
export function toolStatus(result, { finished = false } = {}) {
    if (!result)
        return finished ? { status: 'failed', reason: 'not run' } : { status: 'running' };
    const meta = resultMetadata(result.metadata);
    if (meta.quarantined) {
        return { status: 'failed', reason: 'output blocked: possible prompt injection' };
    }
    if (meta.declined)
        return { status: 'failed', reason: 'declined' };
    if (result.error)
        return { status: 'failed', reason: result.error };
    return { status: 'completed' };
}
/** Index of the assistant message that made this tool call, or -1. */
function callerIndex(thread, toolCallId) {
    return thread.findLastIndex((m) => m.role === 'assistant' && m.toolCalls?.some((c) => c.id === toolCallId));
}
/** A tool call in the thread. */
export function findToolCall(thread, toolCallId) {
    const caller = thread[callerIndex(thread, toolCallId)];
    return caller?.toolCalls?.find((c) => c.id === toolCallId);
}
/** A tool call's arguments as an object; text that is not one comes back as `{ raw }`. */
export function parseToolArgs(json) {
    try {
        const value = JSON.parse(json || '{}');
        return value && typeof value === 'object' && !Array.isArray(value) ? value : { value };
    }
    catch {
        return { raw: json };
    }
}
export function applyEvent(thread, event) {
    switch (event.type) {
        case EventType.MESSAGES_SNAPSHOT:
            return [...event.messages];
        case EventType.TEXT_MESSAGE_START:
            return upsert(thread, event.messageId, (existing) => {
                if (existing)
                    return existing;
                const id = event.messageId;
                if (event.role === 'user')
                    return { id, role: 'user', content: '' };
                if (event.role === 'developer')
                    return { id, role: 'developer', content: '' };
                return { id, role: 'assistant', content: '' };
            });
        case EventType.TEXT_MESSAGE_CONTENT:
            return update(thread, event.messageId, (m) => m.role === 'assistant' ||
                m.role === 'developer' ||
                (m.role === 'user' && typeof m.content === 'string')
                ? { ...m, content: (m.content ?? '') + event.delta }
                : m);
        case EventType.REASONING_MESSAGE_START:
            return upsert(thread, event.messageId, (existing) => existing ?? {
                id: event.messageId,
                role: 'reasoning',
                content: '',
            });
        case EventType.REASONING_MESSAGE_CONTENT:
            return update(thread, event.messageId, (m) => m.role === 'reasoning' ? { ...m, content: m.content + event.delta } : m);
        case EventType.TOOL_CALL_START: {
            const call = {
                id: event.toolCallId,
                type: 'function',
                function: { name: event.toolCallName, arguments: '' },
            };
            const parentId = event.parentMessageId ?? event.toolCallId;
            return upsert(thread, parentId, (existing) => {
                const parent = existing?.role === 'assistant' ? existing : { id: parentId, role: 'assistant' };
                return { ...parent, toolCalls: [...(parent.toolCalls ?? []), call] };
            });
        }
        case EventType.TOOL_CALL_ARGS:
            return mapToolCall(thread, event.toolCallId, (call) => ({
                ...call,
                function: { ...call.function, arguments: call.function.arguments + event.delta },
            }));
        case EventType.TOOL_CALL_RESULT: {
            const { error, ...rest } = resultMetadata(event.metadata);
            const result = {
                id: event.messageId,
                role: 'tool',
                toolCallId: event.toolCallId,
                content: event.content,
                ...(error ? { error } : {}),
                metadata: { ...event.metadata, [SOLENOID_METADATA_KEY]: rest },
            };
            return upsert(thread, event.messageId, () => result);
        }
        case EventType.ACTIVITY_SNAPSHOT:
            return upsert(thread, event.messageId, (existing) => {
                const content = existing?.role === 'activity' && event.replace === false
                    ? { ...existing.content, ...event.content }
                    : event.content;
                const activity = {
                    id: event.messageId,
                    role: 'activity',
                    activityType: event.activityType,
                    content,
                };
                return activity;
            });
        default:
            return thread;
    }
}
/** Replace the message with this id, or append it when there is none. */
function upsert(thread, id, build) {
    const index = thread.findLastIndex((m) => m.id === id);
    if (index === -1)
        return [...thread, build(undefined)];
    const next = [...thread];
    next[index] = build(thread[index]);
    return next;
}
/** Change the message with this id; a missing one leaves the thread as it is. */
function update(thread, id, change) {
    const index = thread.findLastIndex((m) => m.id === id);
    if (index === -1)
        return thread;
    const next = [...thread];
    next[index] = change(thread[index]);
    return next;
}
function mapToolCall(thread, toolCallId, change) {
    const index = callerIndex(thread, toolCallId);
    if (index === -1)
        return thread;
    const parent = thread[index];
    const next = [...thread];
    next[index] = {
        ...parent,
        toolCalls: parent.toolCalls.map((c) => (c.id === toolCallId ? change(c) : c)),
    };
    return next;
}
//# sourceMappingURL=reducer.js.map
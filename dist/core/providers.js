import { ProviderStalledError } from './errors.js';
import { abortReason } from './signals.js';
import { tracedChat } from './tracing.js';
function parseToolArguments(raw) {
    try {
        return JSON.parse(raw || '{}');
    }
    catch {
        return raw;
    }
}
export class OpenAICompatibleProvider {
    client;
    providerName;
    /**
     * @param providerName The backend, which also fixes how reasoning is spelled
     *   on the wire. Shown in logs and traces.
     */
    constructor(client, providerName) {
        this.client = client;
        this.providerName = providerName;
    }
    chat(messages, opts) {
        return tracedChat(this.providerName, messages, opts, () => this.chatInner(messages, opts).catch((error) => {
            throw stallOf(error) ?? error;
        }));
    }
    async chatInner(messages, opts) {
        const wire = messages.map((m) => this.toWire(m));
        const stream = await this.client.chat.completions.create({
            model: opts.model,
            messages: wire,
            stream: true,
            stream_options: { include_usage: true },
            ...(opts.tools.length
                ? { tools: opts.tools }
                : {}),
            ...this.reasoningParams(opts.think),
        }, { signal: opts.signal });
        let content = '';
        let thinking = '';
        let finishReason;
        let usage;
        const reasoningDetails = [];
        const calls = new Map();
        for await (const chunk of stream) {
            if (chunk.usage) {
                const details = chunk.usage.completion_tokens_details;
                usage = {
                    promptTokens: chunk.usage.prompt_tokens,
                    completionTokens: chunk.usage.completion_tokens,
                    totalTokens: chunk.usage.total_tokens,
                    ...(details?.reasoning_tokens != null
                        ? { reasoningTokens: details.reasoning_tokens }
                        : {}),
                };
            }
            const choice = chunk.choices[0];
            if (!choice)
                continue;
            if (choice.finish_reason)
                finishReason = choice.finish_reason;
            const delta = choice.delta;
            if (!delta)
                continue;
            const reasoning = delta.reasoning_content ?? delta.reasoning;
            if (reasoning) {
                thinking += reasoning;
                opts.onDelta?.({ type: 'reasoning', text: reasoning });
            }
            if (delta.reasoning_details?.length)
                reasoningDetails.push(...delta.reasoning_details);
            if (delta.content) {
                content += delta.content;
                opts.onDelta?.({ type: 'text', text: delta.content });
            }
            for (const part of delta.tool_calls ?? []) {
                const existing = calls.get(part.index);
                if (existing) {
                    existing.arguments += part.function?.arguments ?? '';
                    if (part.function?.name)
                        existing.name += part.function.name;
                }
                else {
                    calls.set(part.index, {
                        // Ids are keys across a whole conversation (results in the AG-UI
                        // thread, idempotent writes), so one the server left out is made
                        // unique, not just unique within this answer.
                        id: part.id || `call_${part.index}_${crypto.randomUUID().slice(0, 8)}`,
                        name: part.function?.name ?? '',
                        arguments: part.function?.arguments ?? '',
                    });
                }
            }
        }
        if (opts.signal?.aborted)
            throw abortReason(opts.signal);
        const streamed = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
        // Rebuilt rather than taken off the wire: a stream has no single message
        // object, so this is the assistant turn as the API would have returned it.
        const raw = {
            role: 'assistant',
            content: content || null,
            ...(streamed.length
                ? {
                    tool_calls: streamed.map((call) => ({
                        id: call.id,
                        type: 'function',
                        function: { name: call.name, arguments: call.arguments },
                    })),
                }
                : {}),
            ...(reasoningDetails.length
                ? { reasoning_details: mergeReasoningDetails(reasoningDetails) }
                : {}),
        };
        return {
            role: 'assistant',
            content,
            ...(thinking ? { thinking } : {}),
            ...(streamed.length
                ? {
                    toolCalls: streamed.map((call) => ({
                        id: call.id,
                        name: call.name,
                        arguments: parseToolArguments(call.arguments),
                    })),
                }
                : {}),
            raw,
            ...(usage ? { usage } : {}),
            ...(finishReason ? { finishReason } : {}),
        };
    }
    reasoningParams(think) {
        if (think === undefined || think === true)
            return {};
        if (this.providerName === 'openrouter') {
            return think === false ? { reasoning: { enabled: false } } : { reasoning: { effort: think } };
        }
        // LM Studio and oMLX read `none` as "reasoning off".
        return { reasoning_effort: think === false ? 'none' : think };
    }
    toWire(m) {
        if (m.role === 'assistant' && m.raw) {
            return m.raw;
        }
        if (m.role === 'tool') {
            return { role: 'tool', tool_call_id: m.toolCallId ?? '', content: m.content };
        }
        if (m.role === 'user' && m.images?.length) {
            const parts = [];
            if (m.content) {
                parts.push({ type: 'text', text: m.content });
            }
            for (const img of m.images) {
                parts.push({
                    type: 'image_url',
                    image_url: { url: `data:${img.mimeType};base64,${img.data}` },
                });
            }
            return { role: 'user', content: parts };
        }
        return { role: m.role, content: m.content };
    }
}
/**
 * OpenRouter streams `reasoning_details` as many fragments sharing an index.
 * Resending hundreds of one-word fragments works but bloats every later
 * request, so fragments of the same index and type are joined back into one.
 */
function mergeReasoningDetails(details) {
    const merged = [];
    for (const detail of details) {
        if (!detail || typeof detail !== 'object')
            continue;
        const next = detail;
        const last = merged[merged.length - 1];
        if (last &&
            last.index === next.index &&
            last.type === next.type &&
            typeof last.text === 'string' &&
            typeof next.text === 'string') {
            last.text += next.text;
            continue;
        }
        merged.push({ ...next });
    }
    return merged;
}
/** The stall behind `error`: the SDK reports one before the response as a connection error. */
function stallOf(error) {
    if (error instanceof ProviderStalledError)
        return error;
    const cause = error?.cause;
    return cause instanceof ProviderStalledError ? cause : undefined;
}
/** Whether a failed provider call is worth retrying: rate limits, 5xx, dropped connections. */
export function isTransientProviderError(error) {
    // A server that went quiet once will likely do so again; the next route is the better bet.
    if (stallOf(error))
        return false;
    const candidate = error;
    const status = candidate?.status ?? candidate?.statusCode;
    if (status === 408 || status === 409 || status === 429)
        return true;
    if (typeof status === 'number' && status >= 500)
        return true;
    const code = candidate?.code ?? candidate?.cause?.code ?? '';
    return (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT'].includes(code) ||
        ['TimeoutError', 'APIConnectionError', 'APIConnectionTimeoutError'].includes(candidate?.name ?? '') ||
        // undici: "fetch failed" before a response, "terminated" when the server
        // drops a stream part-way through.
        (candidate?.name === 'TypeError' &&
            (candidate?.message?.includes('fetch failed') === true ||
                candidate?.message === 'terminated')));
}
//# sourceMappingURL=providers.js.map
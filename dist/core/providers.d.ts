import type { TextOrigin } from '@elicollinson/solenoid-security';
/**
 * Chat Providers
 *
 * One normalized chat interface for the agent loop, and one implementation of
 * it: OpenAI-compatible Chat Completions. That covers every supported backend:
 * LM Studio and oMLX (local, `/v1`) and OpenRouter, which differ only in how
 * they spell reasoning on the wire.
 *
 * Every call streams, even though `chat()` resolves to one finished message.
 * Streaming is what lets the UI draw text as it arrives (`onDelta`) and what
 * lets an AbortSignal actually stop server-side generation.
 *
 * Ported from Solenoid-Assistant src/core/providers.ts. The Ollama and
 * Anthropic adapters were left behind; the message shape was kept so the two
 * repos can converge on one core later.
 */
import type OpenAI from 'openai';
import type { FunctionToolDefinition } from './tools.js';
export type ThinkLevel = boolean | 'low' | 'medium' | 'high';
export interface ToolCall {
    id: string;
    name: string;
    /**
     * Parsed object when valid. Malformed provider JSON is preserved as the raw
     * string so the tool boundary can return repair feedback on the next turn.
     */
    arguments: unknown;
}
export interface TokenUsage {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    reasoningTokens?: number;
}
export interface ChatImage {
    mimeType: string;
    /** Base64-encoded image bytes (without a `data:...;base64,` prefix). */
    data: string;
}
export interface ChatMessage {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string;
    /** Optional multimodal image attachments (serialized as OpenAI `image_url` data URLs). */
    images?: ChatImage[];
    /**
     * Who wrote this, for the injection screen. Absent means `external`, the
     * safe default. Set `operator` only where a person is typing to their own
     * agent. Transport ignores it: it never reaches a provider API.
     */
    origin?: TextOrigin;
    /**
     * Set by the agent loop on every message it produced or already screened
     * (assistant turns, tool results). A conversation replays its transcript on
     * every turn; without this mark the whole history would be re-screened each
     * time, which costs a judge call per turn and, because the screen joins text
     * of one origin before it looks, can flag a long run of individually clean
     * turns on the concatenation alone.
     */
    screened?: boolean;
    thinking?: string;
    toolCalls?: ToolCall[];
    toolCallId?: string;
    toolName?: string;
    /**
     * Provider-native assistant payload, echoed back verbatim on later turns.
     * OpenRouter needs its `reasoning_details` resent to continue a reasoning
     * model across tool calls. Never edit this.
     */
    raw?: unknown;
    usage?: TokenUsage;
    /** Provider stop signal, normalized without discarding the native value. */
    finishReason?: string;
    /** Optional Solenoid metadata (e.g. `{ solenoid: { source: 'voice', model } }`). Transport ignores it. */
    metadata?: Record<string, unknown>;
}
/** A streamed fragment of the turn in progress. */
export interface ChatDelta {
    type: 'text' | 'reasoning';
    text: string;
}
export interface ChatOptions {
    model: string;
    tools: FunctionToolDefinition[];
    think?: ThinkLevel;
    signal?: AbortSignal;
    turn?: number;
    /** Called for every text or reasoning fragment as it arrives. */
    onDelta?: (delta: ChatDelta) => void;
}
export interface ChatProvider {
    chat(messages: ChatMessage[], opts: ChatOptions): Promise<ChatMessage>;
    /** Backend label surfaced on LLM spans as llm.provider. */
    readonly providerName: string;
}
export interface ModelRoute {
    client: ChatProvider;
    model: string;
}
/** Ordered route chain with its non-empty invariant represented in the type. */
export type ModelRouteChain = readonly [ModelRoute, ...ModelRoute[]];
/**
 * How a backend spells reasoning.
 * - `lmstudio` and `omlx`: `reasoning_effort` on the request, `reasoning_content`
 *   on the response.
 * - `openrouter`: a `reasoning` object on the request, `reasoning` plus
 *   `reasoning_details` on the response.
 */
export type ReasoningDialect = 'lmstudio' | 'openrouter' | 'omlx';
export interface OpenAICompatibleClient {
    chat: {
        completions: {
            create(body: OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming, options?: {
                signal?: AbortSignal | null;
            }): AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk> | PromiseLike<AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>>;
        };
    };
}
export declare class OpenAICompatibleProvider implements ChatProvider {
    private readonly client;
    readonly providerName: ReasoningDialect;
    /**
     * @param providerName The backend, which also fixes how reasoning is spelled
     *   on the wire. Shown in logs and traces.
     */
    constructor(client: OpenAICompatibleClient, providerName: ReasoningDialect);
    chat(messages: ChatMessage[], opts: ChatOptions): Promise<ChatMessage>;
    private chatInner;
    private reasoningParams;
    private toWire;
}
/** Whether a failed provider call is worth retrying: rate limits, 5xx, dropped connections. */
export declare function isTransientProviderError(error: unknown): boolean;
//# sourceMappingURL=providers.d.ts.map
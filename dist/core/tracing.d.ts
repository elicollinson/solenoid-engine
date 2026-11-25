import { OpenInferenceSpanKind, SemanticConventions } from '@arizeai/openinference-semantic-conventions';
import { type Attributes, type Span, SpanStatusCode } from '@opentelemetry/api';
import type { ChatMessage, ChatOptions } from './providers.js';
export type SpanKind = keyof typeof OpenInferenceSpanKind;
export type TraceFilter = () => boolean;
export type { Attributes, Span };
export { SemanticConventions, SpanStatusCode };
/**
 * Register a process-wide filter that can suppress OTel span creation (e.g.
 * privateSourceContext for candidate screenshots).
 */
export declare function setTraceFilter(filter: TraceFilter | undefined): void;
/**
 * Scope a trace filter to an async execution tree (e.g. per-agent or per-run
 * `shouldTrace`) without affecting concurrent runs. Composes with any enclosing
 * scoped filter so a suppressed parent never leaks child spans.
 */
export declare function withTraceFilter<T>(filter: TraceFilter | undefined, fn: () => T): T;
export declare function safeJson(value: unknown, indent?: number): string;
/** Serialize a transcript for tracing without provider-native payloads or raw image bytes. */
export declare function safeMessagesJson(messages: ChatMessage[]): string;
/**
 * Run `fn` inside an active span of the given OpenInference kind. The span is
 * the active context, so nested spans attach to it. Errors are recorded and
 * rethrown.
 *
 * `attributes` is a function so that serializing a transcript is skipped
 * entirely while no tracer provider is registered or while tracing is
 * suppressed by a trace filter.
 */
export declare function withSpanKind<T>(kind: SpanKind, name: string, attributes: () => Attributes, fn: (span: Span) => Promise<T>): Promise<T>;
/** One LLM span around one provider call. */
export declare function tracedChat(providerName: string, messages: ChatMessage[], opts: ChatOptions, inner: () => Promise<ChatMessage>): Promise<ChatMessage>;
//# sourceMappingURL=tracing.d.ts.map
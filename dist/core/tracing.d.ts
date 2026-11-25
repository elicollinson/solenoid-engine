/**
 * Tracing
 *
 * OpenInference span helpers over the global OpenTelemetry API. Spans are
 * no-ops until a tracer provider is registered (see ../telemetry/weave.ts), so
 * the core carries no exporter and no vendor.
 *
 * `withSpanKind` is the single primitive every traced seam builds on: AGENT
 * for a run, LLM for a model call, TOOL for a tool call, GUARDRAIL for an
 * injection screen.
 *
 * Ported from Solenoid-Assistant src/core/tracing/.
 */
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
export declare function setTraceFilter(_filter: TraceFilter | undefined): void;
export declare function safeJson(value: unknown, indent?: number): string;
/** Serialize a transcript for tracing without provider-native payloads. */
export declare function safeMessagesJson(messages: ChatMessage[]): string;
/**
 * Run `fn` inside an active span of the given OpenInference kind. The span is
 * the active context, so nested spans attach to it. Errors are recorded and
 * rethrown.
 *
 * `attributes` is a function so that serializing a transcript is skipped
 * entirely while no tracer provider is registered, which is the default.
 */
export declare function withSpanKind<T>(kind: SpanKind, name: string, attributes: () => Attributes, fn: (span: Span) => Promise<T>): Promise<T>;
/** One LLM span around one provider call. */
export declare function tracedChat(providerName: string, messages: ChatMessage[], opts: ChatOptions, inner: () => Promise<ChatMessage>): Promise<ChatMessage>;
//# sourceMappingURL=tracing.d.ts.map
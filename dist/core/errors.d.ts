/**
 * Errors
 *
 * Everything a run can fail with, so callers dispatch on type rather than on
 * message text.
 */
import type { ScreeningBoundary as SecurityScreeningBoundary } from '@elicollinson/solenoid-security';
/**
 * The model server went quiet: no first byte, or no further chunk, within the
 * provider's stall limit (see ./stall.ts). Not retried on the same route.
 */
export declare class ProviderStalledError extends Error {
    readonly phase: 'first_byte' | 'idle';
    readonly waitedMs: number;
    readonly provider?: string | undefined;
    readonly code = "PROVIDER_STALLED";
    constructor(phase: 'first_byte' | 'idle', waitedMs: number, provider?: string | undefined);
}
/** The caller's signal fired. Never retried, never advanced to another route. */
export declare class AgentAbortedError extends Error {
    readonly code = "AGENT_ABORTED";
    constructor();
}
export declare class AgentRunError extends Error {
    readonly code = "AGENT_RUN_FAILED";
    constructor(message: string, options?: ErrorOptions);
}
/**
 * Where untrusted text enters the loop: the messages a run starts from, and
 * the result of every tool that reaches the world (see `reachesWorld` in
 * ./tools.ts). The model's own turns are not screened. They are not
 * untrusted text, and against the Gemma judge an ordinary planning turn
 * ("I should read that URL") was flagged often enough to stop a quarter of
 * everyday runs. Injected text is caught where it arrives, before the model
 * reads it.
 */
export type ScreeningBoundary = Extract<SecurityScreeningBoundary, 'input' | 'tool_output'>;
export declare class PromptInjectionDetectedError extends Error {
    readonly boundary: ScreeningBoundary;
    readonly code = "PROMPT_INJECTION_DETECTED";
    constructor(boundary: ScreeningBoundary);
}
/** Non-PI content safety filter match (CSAM, hate, dangerous, etc.). Distinct from prompt injection. */
export declare class ContentSafetyDetectedError extends Error {
    readonly boundary: ScreeningBoundary;
    readonly matchedFilters: string[];
    readonly code = "CONTENT_SAFETY_DETECTED";
    constructor(boundary: ScreeningBoundary, matchedFilters?: string[], message?: string);
}
/** The screen could not reach a verdict. Fails closed: the run stops. */
export declare class PromptInjectionScreeningError extends Error {
    readonly code = "PROMPT_INJECTION_SCREENING_FAILED";
    constructor(options?: ErrorOptions);
}
export declare function isPromptInjectionDetectedError(error: unknown): error is PromptInjectionDetectedError;
export declare function isContentSafetyDetectedError(error: unknown): error is ContentSafetyDetectedError;
export declare function isPromptInjectionScreeningError(error: unknown): error is PromptInjectionScreeningError;
/** An injection/content-safety verdict, or no verdict at all. Either way the run ends here. */
export declare function isScreeningFailure(error: unknown): boolean;
//# sourceMappingURL=errors.d.ts.map
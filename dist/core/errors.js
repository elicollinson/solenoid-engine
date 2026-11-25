/**
 * The model server went quiet: no first byte, or no further chunk, within the
 * provider's stall limit (see ./stall.ts). Not retried on the same route.
 */
export class ProviderStalledError extends Error {
    phase;
    waitedMs;
    provider;
    code = 'PROVIDER_STALLED';
    constructor(phase, waitedMs, provider) {
        super(phase === 'first_byte'
            ? `Model server sent nothing for ${Math.round(waitedMs / 1000)}s`
            : `Model server stopped streaming for ${Math.round(waitedMs / 1000)}s`);
        this.phase = phase;
        this.waitedMs = waitedMs;
        this.provider = provider;
        this.name = 'ProviderStalledError';
    }
}
/** The caller's signal fired. Never retried, never advanced to another route. */
export class AgentAbortedError extends Error {
    code = 'AGENT_ABORTED';
    constructor() {
        super('Agent run was interrupted');
        this.name = 'AgentAbortedError';
    }
}
export class AgentRunError extends Error {
    code = 'AGENT_RUN_FAILED';
    constructor(message, options) {
        super(message, options);
        this.name = 'AgentRunError';
    }
}
export class PromptInjectionDetectedError extends Error {
    boundary;
    code = 'PROMPT_INJECTION_DETECTED';
    constructor(boundary) {
        super(`Prompt injection detected at ${boundary} boundary`);
        this.boundary = boundary;
        this.name = 'PromptInjectionDetectedError';
    }
}
/** Non-PI content safety filter match (CSAM, hate, dangerous, etc.). Distinct from prompt injection. */
export class ContentSafetyDetectedError extends Error {
    boundary;
    matchedFilters;
    code = 'CONTENT_SAFETY_DETECTED';
    constructor(boundary, matchedFilters = [], message) {
        super(message ??
            `Content safety policy blocked text at ${boundary} boundary${matchedFilters.length ? ` (${matchedFilters.join(', ')})` : ''}`);
        this.boundary = boundary;
        this.matchedFilters = matchedFilters;
        this.name = 'ContentSafetyDetectedError';
    }
}
/** The screen could not reach a verdict. Fails closed: the run stops. */
export class PromptInjectionScreeningError extends Error {
    code = 'PROMPT_INJECTION_SCREENING_FAILED';
    constructor(options) {
        super('Prompt injection screening failed', options);
        this.name = 'PromptInjectionScreeningError';
    }
}
export function isPromptInjectionDetectedError(error) {
    return error instanceof PromptInjectionDetectedError;
}
export function isContentSafetyDetectedError(error) {
    return error instanceof ContentSafetyDetectedError;
}
export function isPromptInjectionScreeningError(error) {
    return error instanceof PromptInjectionScreeningError;
}
/** An injection/content-safety verdict, or no verdict at all. Either way the run ends here. */
export function isScreeningFailure(error) {
    return (error instanceof PromptInjectionDetectedError ||
        error instanceof ContentSafetyDetectedError ||
        error instanceof PromptInjectionScreeningError);
}
//# sourceMappingURL=errors.js.map
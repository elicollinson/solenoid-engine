/**
 * Fetch with Timeout
 *
 * Wraps the standard fetch API with an AbortSignal-based timeout.
 * Throws an error if the request exceeds the specified duration.
 */
export declare function fetchWithTimeout(url: string | URL, init?: RequestInit, timeoutMs?: number): Promise<Response>;
//# sourceMappingURL=fetch.d.ts.map
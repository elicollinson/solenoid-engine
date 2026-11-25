export declare function abortReason(signal: AbortSignal): Error;
/** Settle with `promise`, or reject with the abort reason as soon as `signal` fires. */
export declare function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T>;
/** Resolve after `ms`, or reject with the abort reason if `signal` fires first. */
export declare function waitFor(ms: number, signal: AbortSignal): Promise<void>;
//# sourceMappingURL=signals.d.ts.map
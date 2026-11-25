export interface StallLimits {
    firstByteMs: number;
    idleMs: number;
    /** Named on the error, so a hint can point at this provider's limits. */
    provider?: string;
}
export declare function stallGuardedFetch(limits: StallLimits, inner?: typeof fetch): typeof fetch;
//# sourceMappingURL=stall.d.ts.map
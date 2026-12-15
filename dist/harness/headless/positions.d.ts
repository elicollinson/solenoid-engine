/**
 * Where a write falls among identical calls: the counting at the heart of
 * idempotency keys (idempotency.ts), pure so it can be proved
 * (VERIFICATION.md).
 */
/** One tool call in a transcript, in order: its id, and whether it is the same tool with the same arguments. */
export interface CallSite {
    id: string;
    same: boolean;
}
/**
 * How many of the first `n` calls are identical to the one asked about. The
 * specification of `positionOf`, written as code so that both provers check
 * the same contract; nothing calls it at run time.
 */
export declare function countSame(calls: readonly CallSite[], n: number): number;
/**
 * The position of the call `toolCallId` among the identical calls, counting
 * from one. Ids may repeat across turns (a server that sends none is given
 * `call_<index>`), so it is the last call with that id: the current turn's.
 * A call not found (or no id given) is placed after every identical call
 * there is, or first.
 */
export declare function positionOf(calls: readonly CallSite[], toolCallId: string | undefined): number;
//# sourceMappingURL=positions.d.ts.map
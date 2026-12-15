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
//@ pure
export function countSame(calls: readonly CallSite[], n: number): number {
  //@ verify
  //@ requires 0 <= n && n <= calls.length
  //@ decreases n
  //@ type n nat
  return n === 0 ? 0 : countSame(calls, n - 1) + (calls[n - 1]!.same ? 1 : 0);
}

/**
 * The position of the call `toolCallId` among the identical calls, counting
 * from one. Ids may repeat across turns (a server that sends none is given
 * `call_<index>`), so it is the last call with that id: the current turn's.
 * A call not found (or no id given) is placed after every identical call
 * there is, or first.
 */
export function positionOf(calls: readonly CallSite[], toolCallId: string | undefined): number {
  //@ verify
  //@ ensures \result >= 1
  //@ ensures forall(i: nat, (i < calls.length && calls[i].same && toolCallId === calls[i].id && forall(j: nat, (i < j && j < calls.length) ==> !(calls[j].same && toolCallId === calls[j].id))) ==> \result === countSame(calls, i + 1))
  //@ ensures forall(i: nat, i < calls.length ==> !(calls[i].same && toolCallId === calls[i].id)) ==> \result === (countSame(calls, calls.length) > 0 ? countSame(calls, calls.length) : 1)
  let count = 0;
  let found = 0;
  //@ ghost let last = -1
  for (const call of calls) {
    //@ invariant count === countSame(calls, _call_idx)
    //@ invariant -1 <= last && last < _call_idx
    //@ invariant last === -1 ==> found === 0 && forall(i: nat, i < _call_idx ==> !(calls[i].same && toolCallId === calls[i].id))
    //@ invariant last >= 0 ==> calls[last].same
    //@ invariant last >= 0 ==> toolCallId === calls[last].id
    //@ invariant last >= 0 ==> found === countSame(calls, last + 1) && found >= 1
    //@ invariant last >= 0 ==> forall(j: nat, (last < j && j < _call_idx) ==> !(calls[j].same && toolCallId === calls[j].id))
    if (!call.same) continue;
    count = count + 1;
    if (toolCallId !== undefined && call.id === toolCallId) {
      found = count;
      //@ ghost last = _call_idx
    }
  }
  if (found > 0) return found;
  return count > 0 ? count : 1;
}

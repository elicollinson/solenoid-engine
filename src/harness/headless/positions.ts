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
 * The position of the call `toolCallId` among the identical calls, counting
 * from one. Ids may repeat across turns (a server that sends none is given
 * `call_<index>`), so it is the last call with that id: the current turn's.
 * A call not found (or no id given) is placed after every identical call
 * there is, or first.
 */
export function positionOf(calls: readonly CallSite[], toolCallId: string | undefined): number {
  //@ verify
  let count = 0;
  let found = 0;
  for (const call of calls) {
    if (!call.same) continue;
    count = count + 1;
    if (toolCallId !== undefined && call.id === toolCallId) found = count;
  }
  if (found > 0) return found;
  return count > 0 ? count : 1;
}

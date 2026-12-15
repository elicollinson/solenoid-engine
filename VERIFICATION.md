# Verification

Parts of this engine are formally verified with [LemmaScript](https://github.com/midspiral/LemmaScript) and [Dafny](https://dafny.org). LemmaScript translates annotated TypeScript into Dafny, and Dafny proves the annotations. Where LemmaScript cannot take the code (a generator, a class with a cache), the algorithm is transcribed into a Dafny **model**. Each model is labelled as one below, because its link to the code is by reading, not by translation.

The permission rules this engine applies live in `@elicollinson/solenoid-security` and are verified there (see that repository's `VERIFICATION.md`).

```bash
scripts/verify-proofs.sh        # needs node, git, Dafny 4.11.0 and Z3 4.12.1 on PATH
```

CI runs the same command (`.github/workflows/proofs.yml`) and fails if a committed generated file is out of date.

## What is proved

### Checkpoint log: `src/harness/checkpointLog.ts`

Proofs: `verification/dafny/src/harness/checkpointLog.dfy`, plus two models. 32 obligations in all.

| Result | Kind | Says |
|---|---|---|
| `diffList` postconditions | code | Storing the delta and applying it to the previous list gives back the new list (as JSON text). The delta keeps every element it can: the first element it does not keep differs. |
| `applyListDelta` postcondition | code | Keep the first `keep`, then add `add` as text. Proved for the path that returns; the "missing record" throw is the precondition. |
| `LogReplaysLastSnapshot` | spec | A log written by diffing each snapshot against the one before it folds back to the last snapshot. |
| `FoldBackwardsIsReversedFold` | model (`models/foldBackwards.dfy`) | `foldBackwards` yields exactly the folded list, last to first, and reads no record past the start of the list. A randomized test (`tests/harness/checkpoint-log.test.ts`) checks the same property against the real generator. |
| `SaveKeepsInv`, `DropKeepsInv`, `ExternalAppendKeepsInv` | model (`models/checkpointFoldCache.dfy`) | `CheckpointFolds` diffs a new snapshot against exactly what the stored rows fold to. This holds through saves whose write succeeds or fails, eviction, `forget`, and rows appended by another process. |
| `ExternalRewriteCanBreakBase` | model | ...but not through another process *rewriting* a session's rows to the same seq. See "Findings". |

### MCP tool names: `src/mcp/manager.ts`

`mcpToolName` keeps a tool name that already starts with `<server>_` or `<server>-`, and prefixes `<server>_` otherwise (3 obligations). Combined with the capability theorems in solenoid-security, this gives the finding below.

## What is trusted

1. **`text` (an extern).** The proofs treat `JSON.stringify(value) ?? 'null'` as an opaque, deterministic function. They do not depend on what it returns.
2. **Models are transcriptions.** `foldBackwards` and `CheckpointFolds`/`SqliteCheckpointStore.saveSync` are modelled by hand. A change to that code needs the model checked again.
3. **The toolchain.** LemmaScript is a tech preview. It is pinned to commit `6410615` with `verification/lemmascript.patch` applied. Dafny 4.11.0 and Z3 4.12.1 are also trusted.

Sanity checks: `lemma Vacuity() ensures false` does not verify against these files. A concrete log folds backwards to the expected list, and a wrong expected list is refused.

## Not verified yet

Planned, in order: subagent tool attenuation (`subagents.ts`), the headless run lifecycle (`headless/queue.ts`), idempotency keys (`headless/idempotency.ts`), the AG-UI thread reducer, and skill parsing.

## Code changes made for verification

All behaviour-preserving. Lint, typecheck and tests pass.

- `checkpointLog.ts`: the JSON helper `text` is a function declaration (an extern), not an arrow constant. `diffList` returns a named `ListDiff` interface (the same shape).

## Findings

**A capability-level deny does not cover every tool of an MCP server.** A tool the server names `calendar-delete_event` keeps that name, and its capability is `calendar-delete.write`, not `calendar.write`. Under `{"calendar.write": "deny", "*": "allow"}` it resolves to allow. The server picks its tool names, so this is in its own hands. Servers named with `_` or `-` are affected in further ways. The full table, and the proofs, are in solenoid-security's `VERIFICATION.md`. Status: open, needs a design choice.

**The fold cache can go stale when another process rewrites a session's rows to the seq it has cached.** `CheckpointFolds` trusts its entry whenever the entry's seq equals the session's last stored seq. The rows can be rewritten while keeping that seq:

- `CompositeCheckpointStore.load` replaces the local log with the remote snapshot when the remote seq is `>=` the local one;
- or a session is deleted and saved again under the same id.

If that happens in another process sharing the same SQLite file (the default `~/.solenoid/checkpoints.db`), this process's next save is diffed against lists the rows no longer hold. The model's `ExternalRewriteCanBreakBase` shows such a state. In the common case the remote copy at the same seq has the same content, and the base is still right. It goes wrong only when the two differ at the same seq, as after a fork between devices. Likelihood: low. Status: open. A possible fix is to stamp the cache with something every rewrite changes (for example the last row's `created_at`), not the seq alone.

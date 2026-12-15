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

### Subagent tool attenuation: `src/harness/attenuation.ts`

Proofs: `verification/dafny/src/harness/attenuation.dfy` (6 obligations). `SubagentManager.spawn` used to work this out inline; it now calls `grantChildTools`, throws its refusal, and builds the child's group opener from the groups it grants. The proof is about the code itself, translated by LemmaScript, not a model.

For every parent (held tools, groups, read-only or not) and every request, when `grant` grants:

| Result | Says |
|---|---|
| tools from the parent | Each tool given is one the parent holds or has in one of its groups. |
| depth one | No tool given is a subagent tool (`spawn_subagent`, ...) or the group opener. |
| read-only | A read-only child gets no `write` tool, neither directly nor in a group. |
| groups | Each group given is one of the parent's, cut to some of its own tools, none a write when read-only, and not empty. |
| named tools | Asked for tools by name, the child gets exactly those, each once; asking for a name the parent cannot pass on is refused. Asked only for groups, it gets no loose tools. |
| named groups | Asked for groups, it gets exactly those, and asking for an unknown one is refused. |
| no request | It gets every tool the parent may pass on (the non-writes when read-only), and every group with something usable. |

What it does **not** say: that the tools *inside* a granted group are grantable. Groups are passed on as the parent has them, so depth one also rests on no group holding a subagent tool or the opener. The engine builds no such group today; see "Findings".

Two tests tie the proof to the rest of the code: `tests/harness/attenuation.test.ts` runs `grantChildTools` against the pre-move inline code on 2000 random parents and requests (tools, groups and refusal wording all equal), and `tests/harness/subagent-attenuation.test.ts` checks that the tools `SubagentManager` builds are exactly the names the proof withholds.

## What is trusted

1. **Externs.** The proofs treat `text` (`JSON.stringify(value) ?? 'null'`) in `checkpointLog.ts`, and `offerable` and `keyList` in `attenuation.ts`, as opaque functions. They do not depend on what these return: `text` is only compared with itself, and the other two only word a refusal (the differential test checks that wording).
2. **`grantChildTools`'s cast.** The proved function, `grant`, works on the `Grantable` shape; `grantChildTools` casts its result back to the caller's own tool and group types. That is sound because `grant` only returns objects it was given (proved: "tools from the parent", "groups"), and a test checks the identity.
3. **Models are transcriptions.** `foldBackwards` and `CheckpointFolds`/`SqliteCheckpointStore.saveSync` are modelled by hand. A change to that code needs the model checked again.
4. **The toolchain.** LemmaScript is a tech preview. It is pinned to commit `6410615` with `verification/lemmascript.patch` applied. Dafny 4.11.0 and Z3 4.12.1 are also trusted.

Sanity checks: `lemma Vacuity() ensures false` does not verify against these files. A concrete log folds backwards to the expected list, and a wrong expected list is refused. In `attenuation.dfy`, four mutations of the translated code (dropping the grantable check, the read-only filter, the empty-group refusal, or the de-duplication) each fail to verify.

## Not verified yet

Planned, in order: the headless run lifecycle (`headless/queue.ts`), idempotency keys (`headless/idempotency.ts`), the AG-UI thread reducer, and skill parsing.

## Code changes made for verification

All behaviour-preserving. Lint, typecheck and tests pass.

- `subagents.ts` → `attenuation.ts`: the attenuation in `SubagentManager.spawn` moved, unchanged in behaviour, into `grantChildTools`, which returns a refusal rather than throwing. Iteration over `new Set(names)` became a loop that skips names already seen (the same order: first occurrence). `SUBAGENT_TOOL_NAMES` and `OPEN_TOOL_GROUP` are defined there; `toolGroups.ts` re-exports `OPEN_TOOL_GROUP`, so the public export is unchanged.
- `checkpointLog.ts`: the JSON helper `text` is a function declaration (an extern), not an arrow constant. `diffList` returns a named `ListDiff` interface (the same shape).

## Findings

**A capability-level deny does not cover every tool of an MCP server.** A tool the server names `calendar-delete_event` keeps that name, and its capability is `calendar-delete.write`, not `calendar.write`. Under `{"calendar.write": "deny", "*": "allow"}` it resolves to allow. The server picks its tool names, so this is in its own hands. Servers named with `_` or `-` are affected in further ways. The full table, and the proofs, are in solenoid-security's `VERIFICATION.md`. Status: open, needs a design choice.

**The fold cache can go stale when another process rewrites a session's rows to the seq it has cached.** `CheckpointFolds` trusts its entry whenever the entry's seq equals the session's last stored seq. The rows can be rewritten while keeping that seq:

- `CompositeCheckpointStore.load` replaces the local log with the remote snapshot when the remote seq is `>=` the local one;
- or a session is deleted and saved again under the same id.

If that happens in another process sharing the same SQLite file (the default `~/.solenoid/checkpoints.db`), this process's next save is diffed against lists the rows no longer hold. The model's `ExternalRewriteCanBreakBase` shows such a state. In the common case the remote copy at the same seq has the same content, and the base is still right. It goes wrong only when the two differ at the same seq, as after a fork between devices. Likelihood: low. Status: open. A possible fix is to stamp the cache with something every rewrite changes (for example the last row's `created_at`), not the seq alone.

**Groups are passed to a child unfiltered.** A child asked for tools by name never gets a subagent tool or the opener: `grant` refuses those names. Tools that reach it inside a group are not checked the same way. Depth one therefore also depends on no `ToolGroup` containing `spawn_subagent` and the like, or `open_tool_group`. Nothing in the engine builds such a group, but `ToolGroup` is a public interface and `defineToolGroup` does not check its tools, so an app could. Not a bug in the engine today; a cheap hardening is to apply `grantable` to group tools too (the proof would then cover depth one outright). Status: open, a suggestion.

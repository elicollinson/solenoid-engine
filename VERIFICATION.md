# Verification

Parts of this engine are formally verified with [LemmaScript](https://github.com/midspiral/LemmaScript) and [Dafny](https://dafny.org). LemmaScript translates annotated TypeScript into Dafny, and Dafny proves the annotations. Where LemmaScript cannot take the code (a generator, a class with a cache), the algorithm is transcribed into a Dafny **model**. Each model is labelled as one below, because its link to the code is by reading, not by translation.

The permission rules this engine applies live in `@elicollinson/solenoid-security` and are verified there (see that repository's `VERIFICATION.md`).

```bash
scripts/verify-proofs.sh        # Dafny: needs node, git, Dafny 4.11.0 and Z3 4.12.1 on PATH
scripts/verify-lean.sh          # Lean: needs node, git and elan
```

CI runs both (`.github/workflows/proofs.yml`, with `--ci`, on pushes to and pull requests against `main`) and fails if a committed generated file is out of date. The Lean job is allowed to fail: it depends on Mathlib's prebuilt cache.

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

Proofs: `verification/dafny/src/harness/attenuation.dfy` (7 obligations). `SubagentManager.spawn` used to work this out inline; it now calls `grantChildTools`, throws its refusal, and builds the child's group opener from the groups it grants. The proof is about the code itself, translated by LemmaScript, not a model.

For every parent (held tools, groups, read-only or not) and every request, when `grant` grants:

| Result | Says |
|---|---|
| tools from the parent | Each tool given is one the parent holds or has in one of its groups. |
| depth one | No tool given, held or inside a granted group, is a subagent tool (`spawn_subagent`, ...) or the group opener. |
| read-only | A read-only child gets no `write` tool, neither directly nor in a group. |
| groups | Each group given is one of the parent's, cut to some of its own tools, none of them one a child could not be given by name, none a write when read-only, and not empty. |
| named tools | Asked for tools by name, the child gets exactly those, each once; asking for a name the parent cannot pass on is refused. Asked only for groups, it gets no loose tools. |
| named groups | Asked for groups, it gets exactly those, and asking for an unknown one is refused. |
| no request | It gets every tool the parent may pass on (the non-writes when read-only), and every group with something usable. |

Group tools are filtered the same way as held tools (since the hardening below), so depth one rests on nothing outside this function.

Two tests tie the proof to the rest of the code: `tests/harness/attenuation.test.ts` runs `grantChildTools` against the pre-move inline code on 2000 random parents and requests (tools, groups and refusal wording all equal), and `tests/harness/subagent-attenuation.test.ts` checks that the tools `SubagentManager` builds are exactly the names the proof withholds.

### Headless run lifecycle: `src/harness/headless/queue.ts`

Model: `verification/dafny/models/standalone/runLifecycle.dfy` (25 obligations). `SubagentQueue` is async and works through a store, so LemmaScript cannot take it; this is a **model**, transcribed by hand.

**The transition table.** Every change of state the queue makes goes through `move(run, from, patch)`, a compare-and-set on the run's state, or the store's `claim`. The model's `Step` lists them by role, one line per call site. Proved from it:

| Result | Says |
|---|---|
| `TerminalIsFinal`, `RestIsForever` | A run that is done, failed, cancelled or dead never moves again; a child at rest is never live again. |
| `SleepingOnlyWakes` | Only a parent sleeps, only from running, and a sleeping parent can only be woken (to queued) or cancelled. |
| `ParentNeverFails` | A parent is never failed or dead: a failed turn stops it, to be continued. |
| `DeadOnlyAtTheLimit` | A child is dead only once its counted failures reach `maxAttempts`; an uncounted failure (a worker restart, a skill edited mid-batch) never adds an attempt. |

The table is tied to the code by test: the store every queue test runs on (`tests/helpers/headless.ts`) throws on any change of state the table does not allow, and on any unchecked update (`from` omitted) that sets a state. The 54 queue and idempotency tests make 21 distinct changes; all are in the table. Removing a row the code uses fails tests.

**Waking a sleeping parent.** A parent whose turn ends while its children still work goes to sleep; each child that comes to rest runs `childRested`, which reads the parent, lists its children, and wakes it if none is live. The model runs this as two processes, the worker and a command-only process, whose store operations interleave in any order (more orders than the code allows, since `exclusive` serializes a process's own changes). It also models crashes and the worker's `recover()`.

| Result | Says |
|---|---|
| `InvStep` | A parent asleep with no live child always has a wake-up on its way: a pending `childRested`, or the worker's `recover()` after a crash. This holds for every step except a crash of the command process. |
| `AsleepWithNoneLiveIsStable`, `PendingWakeGoesThrough` | While it stays so, nothing undoes it, and no step of a pending `childRested` drops it: a pending wake-up wakes the parent. |
| mutations | Each wake-up the code makes is needed. Leave out `turn_ended`'s own `childRested` after sleeping, `recover()`'s pass over sleeping parents, or the `childRested` after a child rests, and `InvStep` fails. |
| `TickWakesASleeper` | And whatever was lost (a crash of the command process, a store error mid-`childRested`), while the worker is up its next tick wakes a parent asleep with no child live: `wakeSleepers` runs `childRested` for every sleeping parent. Without that pass, `CommandCrashCanLoseThePendingWake` shows the gap it closes. |
| `StaleWakeCanWakeTooEarly` | What can still go wrong; see "Findings". |

### Idempotency keys: `src/harness/headless/positions.ts`

Proofs: `verification/dafny/src/harness/headless/positions.dfy` (13 obligations), and in Lean `src/harness/headless/positions.proof.lean`. The contract is written in the TypeScript, against `countSame`, a specification function there that nothing calls at run time. A headless write's key includes its position among identical calls (same tool, same arguments) in the transcript; `callPosition` lists the transcript's calls and `positionOf` counts.

| Result | Says |
|---|---|
| `positionOf` postconditions | The position of a call is the number of identical calls up to and including the last call with its id. A call not found, or asked about with no id, comes after every identical call, or first. Always at least one. |
| `LaterIdenticalCallIsLater` | Two identical calls in one transcript never share a position, so never a key: a task that means to make a write twice makes it twice. |
| `PositionIgnoresTheRest` | A position depends only on which earlier calls are identical, not on their ids or on the other calls, so the k-th identical write of a retry has the key of the first attempt's k-th. |

The Lean proof checks the same postconditions and loop invariants (with three facts about `countSame` in `positions.spec.lean`); the two lemmas below it are in Dafny only. Mutations: matching only the first call with the id, or placing a missing call one further on, each break both proofs.

Not covered: `canonicalJson` (an extern, as far as this proof goes: identical means equal canonical JSON) and the hash. The old first-match counting fails the first result, which is the bug below.

### AG-UI thread reducer: `src/harness/ag-ui/reducer.ts`

Model: `verification/dafny/models/standalone/threadReducer.dfy` (19 obligations). The reducer is typed against `@ag-ui/core`'s schema types, which LemmaScript cannot take, so this is a **model** of the three operations every event but `MESSAGES_SNAPSHOT` goes through (`upsert`, `update`, `mapToolCall`), over messages with an id and any content.

| Result | Says |
|---|---|
| `UpsertIsFramed`, `ChangeIsFramed` | An event replaces at most one message in place, or appends one at the end; nothing is removed or reordered, and every other message is the very same. |
| `UpsertKeepsIdsUnique`, `RunKeepsIdsUnique` | A thread with unique message ids keeps them unique through any run of events, so `findLastIndex` reaches the only message with an id (`LastIsOnly`). |
| `UnnamedMessageIsUntouched` | A message no event in a run names keeps its place and content. |

`tests/harness/thread-reducer.test.ts` checks the same on the real `applyEvent`: 300 random streams of 30 events each, with ids drawn the way the encoder makes them (a UUID per assistant and reasoning message, `<call>:result`, `<call>:display`). It also checks that a tool call, once in the thread, is never lost. That last property depends on the id spaces staying apart: the test fails if a result may take an assistant message's id. This is why the repeated-id fix below matters.

### Lean

`positionOf` is also proved in Lean 4 with Velvet, from LemmaScript's Lean backend: an independent check by a different prover with no SMT solver. `lsc gen --backend=lean` writes `positions.types.lean` and `positions.def.lean` beside the TypeScript; `positions.spec.lean` and `positions.proof.lean` are written by hand; `verification/lean/lakefile.lean` builds them. The other proved files are not ported: `checkpointLog.ts` and `attenuation.ts` keep their contracts in hand-written Dafny, so a port means restating them, and LemmaScript's Lean backend cannot yet translate `mcp/manager.ts` (`startsWith`).

## What is trusted

1. **Externs.** The proofs treat `text` (`JSON.stringify(value) ?? 'null'`) in `checkpointLog.ts`, and `offerable` and `keyList` in `attenuation.ts`, as opaque functions. They do not depend on what these return: `text` is only compared with itself, and the other two only word a refusal (the differential test checks that wording).
2. **`grantChildTools`'s cast.** The proved function, `grant`, works on the `Grantable` shape; `grantChildTools` casts its result back to the caller's own tool and group types. That is sound because `grant` only returns objects it was given (proved: "tools from the parent", "groups"), and a test checks the identity.
3. **Models are transcriptions.** `foldBackwards`, `CheckpointFolds`/`SqliteCheckpointStore.saveSync`, and the run lifecycle are modelled by hand. For the lifecycle the store is taken to be linearizable: each `get`, `list` and `update` is one atomic step, as `InMemoryQueueStore` is and a database transaction per call would be. A change to that code needs the model checked again.
4. **The toolchain.** LemmaScript is a tech preview. It is pinned to commit `6410615` with `verification/lemmascript.patch` applied. Dafny 4.11.0 and Z3 4.12.1 are also trusted, and for the Lean proof Lean 4.35.0, Velvet 2 (pinned in `scripts/verify-lean.sh`) and Mathlib.

Sanity checks: `lemma Vacuity() ensures false` does not verify against these files. A concrete log folds backwards to the expected list, and a wrong expected list is refused. In `attenuation.dfy`, four mutations of the translated code (dropping the grantable check, the read-only filter, the empty-group refusal, or the de-duplication) each fail to verify.

## Coverage

Every source file, and the strongest thing that holds for it. **Proved**: the shipped code itself is proved against a written contract. **Modelled**: a hand-written model is proved, and tests tie it to the code. **Tested**: tests only; the figure is the share of lines `bun test --coverage` runs (December 2026). Index files that only re-export are left out.

| File | Lines | Coverage | Why no more |
|---|---|---|---|
| `harness/attenuation.ts` | 219 | Proved (Dafny) | Contracts are hand-written Dafny; not ported to Lean. |
| `harness/checkpointLog.ts` | 190 | Proved (Dafny); `foldBackwards` modelled | `foldBackwards` is a generator. Not ported to Lean. |
| `harness/headless/positions.ts` | 59 | Proved (Dafny and Lean) | — |
| `mcp/manager.ts` | 415 | `mcpToolName` proved (Dafny); rest tested, 73% | The rest connects to MCP servers. |
| `harness/headless/queue.ts` | 1,103 | Lifecycle modelled; transitions checked in tests against the model's table; 93% | `async` coordination over a store. The stale-wake finding below is a known gap. |
| `harness/ag-ui/reducer.ts` | 233 | Modelled, with a property test of the real code; 94% | Typed against `@ag-ui/core`'s schema types. |
| `harness/checkpoints.ts` | 1,187 | Fold cache and `saveSync` modelled; rest tested, 85% | SQLite store and session plumbing. |
| `harness/headless/idempotency.ts` | 106 | Counting proved through `positions.ts`; rest tested, 100% | `canonicalJson` and the hash. |
| `harness/headless/summary.ts` | 248 | Tested, 91% | String formatting. `countsLine` leaving out `sleeping` rests on the lifecycle model's `SleepingOnlyWakes`. |
| `harness/skills.ts` | 634 | Tested, 91% | Parsing relies on JavaScript coercion and regexes, which LemmaScript does not model. |
| `harness/subagents.ts` | 525 | Attenuation proved through `attenuation.ts`; rest tested, 97% | Spawning and running child agents. |
| `harness/toolGroups.ts` | 143 | Tested, 100% | Closures over tools. |
| `core/agent.ts` | 1,331 | Tested, 95% | The model loop: streaming, tools, `async`. |
| `core/providers.ts` | 380 | Tested, 99% | Provider SDK adapters. |
| `harness/session.ts` | 1,022 | Tested, 96% | Session state over the store and the agent. |
| `harness/factory.ts` | 602 | Tested, 91% | Wiring. |
| `harness/ag-ui/encoder.ts` | 346 | Tested, 89% | Event encoding. |
| `harness/references.ts`, `profile.ts`, `prompt.ts`, `messages.ts`, `permissions.ts` | 852 | Tested, 77% to 100% | Text and configuration handling; `permissions.ts` delegates to solenoid-security, where the rules are proved. |
| `harness/headless/parentTools.ts`, `memory.ts`, `types.ts` | 760 | Tested, 92% to 100% | Tool definitions and an in-memory store. |
| `core/` (rest: `errors`, `events`, `reviewer`, `signals`, `stall`, `structured`, `text`, `tools`, `tracing`), `utils/logger.ts` | 851 | Tested, 92% to 100% | Small utilities and tracing. |
| `config/` | 391 | Tested, 81% to 100% | Environment and schema. |
| `display/chart.ts`, `tools/chart.ts` | 267 | Tested, 69% and 98% | Chart rendering. |
| `tools/brave-search.ts`, `tools/web-reader.ts`, `tools/web.ts`, `utils/fetch.ts` | 187 | Barely tested, 5% to 62% | Network tools. No test reaches the network; these are the least covered code in the engine. |

Proved code is about 470 of 12,199 lines, plus the parts of `idempotency.ts`, `subagents.ts` and `mcp/manager.ts` that call it. The models cover the run lifecycle, the AG-UI reducer, the checkpoint fold and the fold cache. The rest is `async` coordination, I/O and text handling, where tests are the coverage.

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

**Hardened: groups were passed to a child unfiltered.** A child asked for tools by name never got a subagent tool or the opener, but tools reaching it inside a group were not checked, so depth one also relied on no `ToolGroup` holding one. Nothing in the engine built such a group, but `ToolGroup` is public and `defineToolGroup` does not check. Now `groupTools` drops them from every group a child is given, a group left with nothing is not given (or, asked for, is refused with "has no tools a subagent can be given"), and the proof covers depth one outright. Tested in `tests/harness/attenuation.test.ts`.

**Fixed: a sleeping parent's wake-up was lost if `childRested` did not run to the end.** The wake-up was edge-triggered: only the `childRested` after a child came to rest woke the parent, and nothing looked again until the worker's next `recover()`, at start. One failed store read in `childRested`, or a command-only process stopping after `answer` or `cancelChildren` rested the last child, left the parent asleep with every child done until the worker restarted. Reproduced against the real queue; now tested (`tests/harness/headless-queue.test.ts`, "a parent whose wake-up was lost"). Fix: the worker's tick runs `wakeSleepers`, the pass `recover()` already made, so a lost wake-up is made good at the next tick. A store error in that pass is logged and tried again next tick (in `recover()` it used to throw).

**A wake-up held up in one process can land after the parent has slept again.** `wake` moves the parent with `move(parent, [parent.state], ...)`: the compare-and-set checks the state alone. A `childRested` that saw the parent asleep with no child live, then waited (building the report reads the skills and creates lists), can be overtaken: another process wakes the parent, the worker runs it, it queues a new child and sleeps on it. The held-up wake still finds it `sleeping`, and wakes it with the new child live (ABA). Reproduced with two command-only queues over one store: the parent was moved to `queued` while a child was `running`, told "Your subagents have finished", and given the earlier batch's failure a second time. In that run it then slept again and finished correctly. A model that took the duplicate report at its word could retry the failed items twice. The model shows it as `StaleWakeCanWakeTooEarly`. Likelihood: low (it needs two wakers and a slow store); impact: a spurious parent turn on stale news. Status: open, needs a design choice. The compare-and-set needs to see more than the state, for example `updatedAt` or a sleep counter, which changes `QueueStore.update`'s contract.


**Fixed: a write repeated in a later turn was skipped when the server repeats call ids.** A model server that sends no tool call ids is given `call_<index>` (`providers.ts`), so the first call of every turn is `call_0`. `callPosition` took the first call with the id, so a second identical write in a later turn got the first one's position, hence its key, and was answered from the store instead of being made. Now the last call with the id counts (the current turn's), which is the same as before whenever ids are unique (randomized test against the old code). Tested in `tests/harness/idempotency.test.ts`.

**Fixed: tool call ids a server left out repeated every turn.** `providers.ts` named an id-less call `call_<index>`, so the first call of every turn was `call_0`. The engine keys things by call id across a whole conversation, and this broke two of them. The idempotency fault is above. Also, the AG-UI thread names a result `<id>:result` and the reducer upserts by that id, so a later turn's result replaced an earlier turn's in the thread (reproduced through `Session`: two turns, one result left). Now an id the server leaves out is made unique (`call_<index>_<random>`); tested in `tests/core/providers.test.ts`. Still open: a server that sends its *own* ids and repeats them across turns would hit the same thread merge. I have not found one that does (unverified either way). Making result message ids unique per turn would cover it, at the cost of changing the encoder, the session's own thread building and resume together. Note also that the scripted test provider's default id, `call_<tool name>`, repeats across turns, which is why the suite did not see this.

**Fixed: skill fields and enum values named like `Object.prototype` members.** `parseSkillParams` read `given[name]` off a plain object, so an unsupplied parameter named `constructor`, `toString` or `valueOf` (valid field names) read the prototype's function, was not blank, never fell to its default, and failed as the wrong type. `tallyOutputs` counted in a plain object, so an enum value such as `constructor` counted up from a function. Now own values only, and counts in a `Map`. Found by reading, the same pattern as solenoid-security's `ownRule`; tested in `tests/harness/skill-fields.test.ts`. Likelihood: low.

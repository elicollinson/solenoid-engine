# `@elicollinson/solenoid-engine`

Headless TypeScript agent runtime shared by `solenoid-node` and `Solenoid-Assistant`:

- **Core loop (`./core`)**: streaming OpenAI-compatible & oMLX providers, multimodal messages, static system-prompt KV-cache prefix preservation + ephemeral `turnContext`, fail-closed screening & tool-output quarantine, and route fallback chains.
- **Harness (`./harness`)**: durable `Session` lifecycle, Phase 2 mid-turn interrupt checkpoints, lazy `open_tool_group` loading, first-class `SkillStore` + `open_skill` + `/<slug>` direct slash invocation, monotonically attenuated background subagents with deferred writes, and AG-UI 1.0 event encoding.
- **Headless runs (`./harness`)**: a skill run with nobody watching, and a queue that fans work out to subagents. See [Headless runs](#headless-runs).
- **MCP (`./mcp`)**: lazy-pooled MCP tool loading.
- **Display & Config (`./display`, `./config`)**: shared formatting helpers and Zod settings schemas.

## Verification

```bash
bun install --frozen-lockfile
bun run verify
```

Formal proofs (Dafny, via LemmaScript) of the checkpoint log and other kernels: see [VERIFICATION.md](VERIFICATION.md) and `scripts/verify-proofs.sh`.

## Checkpoints are a log

A checkpoint is stored as how the session's transcript and thread changed since the one before it (`{ keep, add }` per list), and a session is folded from its records on load. `CheckpointStore.save` still takes a snapshot and `load` still returns one, so `Session` does not know. A store uses `CheckpointFolds` to turn each snapshot into the delta it stores, and `foldRecords` to read a session back.

`SqliteCheckpointStore` stores deltas. A file written by an earlier version opens as it is: on first open only the newest row per session is kept, as the base later deltas build on. `SupabaseCheckpointStore` still stores snapshots.

## Headless runs

A headless run is a `Session` driven by a skill instead of a conversation. The pieces:

| Piece | What it is |
|---|---|
| Skill fields | `capabilities`, `inputs`, `output`, `maxSteps`, `subagentSkills`, `revision` on `Skill`. Declarations only: none of them grants anything. |
| References | `Reference`, `ListReference`, `ReferenceRegistry`. Content moves between agents by reference and is resolved into a session's opening message before its first model call. A checkpoint keeps the reference, never the content. |
| `SubagentQueue` | Claims queued runs, gives each a session, and moves it to where it comes to rest. Two slots for children and one for parents. |
| Parent tools | `subagents_queue`, `subagents_status`, `subagents_cancel`, `reference_create`, `workflow_state_get`, `workflow_state_set`. Bound to one parent run and never given to a child. |
| Stores | `QueueStore`, `ListStore`, `ScratchStore`, `IdempotencyStore`. The app provides them; the `InMemory*` classes are the reference implementations. |

```ts
const references = new ReferenceRegistry()
  .register('photo', { media: ['image'], resolve: resolvePhoto })
  .register('scratch', scratchResolver(scratch))
  .register(SUBAGENT_OUTPUT_KIND, subagentOutputResolver(store));

const harness = await createHarness(settings, { checkpointStore, routes, references, baseTools: [] });

const queue = new SubagentQueue({
  harness, store, lists, scratch, references, idempotency,
  skills: { get: (name) => skillsByName.get(name) },      // answers for a disabled skill too
  profileFor: (skill) => ({
    name: `workflow/${skill.name}`,
    systemPrompt: headlessSystemPrompt(skill, groupsOf(skill)),
    tools: toolsOf(skill),                                 // its tool groups, held open
  }),
  grant: (run, capability) => grants.lookup(run.scope, capability), // "allow" | "deny" | undefined
});

await queue.recover();        // once, before the loop: take back what a stopped process left running
queue.startLoop();
await queue.start({ scope: workflowId, skill: 'screenshot-ingestion', params: { hoursBack: 24 } });
```

### A run's states

`queued`, `running`, `sleeping` (a parent whose turn ended while its children were still going), `paused` (stopped at a write that needs a person), `stopped` (held at a checkpoint because its parent stopped), `done`, `failed`, `cancelled`, `dead` (failed as many times as an item may).

### The rules

- **A parent sleeps and is woken.** A parent turn that ends with children going puts it to sleep; it holds no slot. When they have all come to rest it is woken with a summary: per batch, the counts, a tally of each enum field of the children's answers, a results list, a failed list, and the key and error of each child that failed (the first ten; the rest are counted). A turn that ends with none going and nothing unreported finishes the run. There is no tool to wait and none to read a child's answer.
- **A write needs two things.** The skill must declare its capability, and a person must have granted it. Undeclared or denied, it is refused and the model is told. Declared with no answer, the run pauses at a checkpoint and frees its slot; `queue.answer(rootId, capability, allow)` resumes every run paused on it, or fails them. A pause nobody answers within an hour fails.
- **A model server failure is not the item's fault.** The run goes back in the queue with no attempt counted and the queue backs off until `probe` passes (or, without one, until a single run succeeds).
- **A task failure counts against the item's key.** After three the item is `dead` and later runs skip it until the skill's `revision` changes. Queueing the failed list is how a parent retries.
- **A parent that fails or runs out of steps stops the run.** Its running children stop at their next step and its queued ones are not claimed. All keep their checkpoints. `queue.continueRun(rootId)` releases them and gives the parent a fresh budget; `queue.cancel(rootId)` ends the run.
- **A skill edited mid-batch fails its queued children** as "skill changed", without counting an attempt. A skill switched off cancels them.
- **A restart loses nothing.** `recover()` reads each orphaned run's last checkpoint: a child killed mid-turn after a write is failed rather than carried on; everything else goes back in the queue and carries on from that checkpoint.
- **One process works, others command.** A queue built with `commandOnly: true` starts, cancels, continues and answers runs and never claims one. The working queue stops what it has in flight for a run another process moved on.
- **The host can refuse a skill at queue time.** `mayQueue(parent, skill)` answers the sentence a parent is told, for a rule the queue cannot know: a skill edited since a person approved it, say.
- **A repeated write is not made twice.** With an `IdempotencyStore`, every write is keyed by the scope, the run's key, the tool, its arguments and its position among identical calls, and a repeat answers with what the first call returned.

### What the session gained for this

- `SendOptions`: `images`, `metadata`, `threadText`, `schema`, `schemaRepairs`, and `origin: 'external'`.
- `SessionOptions.onInterrupt`: return `'suspend'` to end the turn at the interrupt checkpoint instead of waiting on it. The turn rejects with `SessionSuspendedError`, and `continueFromInterrupt` answers it later.
- `Session.requestSuspend()`: stop the turn at its next step boundary. `Session.continueTurn()` carries a cut-off turn on from its last checkpoint.
- `AgentProfile.policy`: what stands in front of the asker, in place of the standing rules.
- `Harness.createSession(profile, { threadId, parentId })`.
- `ToolContext.toolCallId`, and `RunOptions.schemaRepairs` in the core.

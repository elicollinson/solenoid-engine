/**
 * Phase 2 Mid-Turn Checkpoints, Durable Interrupt Resume, Orphan Reconciliation
 * & External Turn Provenance Tests.
 *
 * 100% offline / sandbox-safe: uses ScriptedProvider and local SQLite files
 * (mkdtempSync / :memory:) with zero network or TCP listeners.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AGUIEvent, EventType } from '@ag-ui/core';
import { z } from 'zod';
import { AppSettingsSchema } from '../../src/config/index.js';
import { Agent, type ChatMessage, defineTool } from '../../src/core/index.js';
import {
  APPROVAL_REASON,
  type CheckpointKind,
  type PendingCheckpointState,
  type SaveCheckpointInput,
  type SavedCheckpointMeta,
  Session,
  type SessionCheckpointer,
  type SessionStatus,
  SqliteCheckpointStore,
  approvalAnswer,
  createHarness,
} from '../../src/harness/index.js';
import { ScriptedProvider, call, say } from '../helpers/scripted-provider.js';

const DEVICE = { id: 'dev-test-1', name: 'test-mac' };

const tempDirs: string[] = [];
const openStores: SqliteCheckpointStore[] = [];

function makeTempDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'solenoid-midturn-cp-'));
  tempDirs.push(dir);
  return join(dir, 'checkpoints.db');
}

function trackStore(store: SqliteCheckpointStore): SqliteCheckpointStore {
  openStores.push(store);
  return store;
}

afterEach(async () => {
  while (openStores.length) {
    const store = openStores.pop()!;
    await store.close();
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function checkpointerFor(store: SqliteCheckpointStore, sessionId: string): SessionCheckpointer {
  return {
    save: (cp) => store.save({ ...cp, sessionId, device: DEVICE }),
    clear: () => store.delete(sessionId),
  };
}

function makeReadTool(name: string, log: string[]) {
  return defineTool({
    name,
    description: `Read data with ${name}.`,
    kind: 'read',
    schema: z.object({ query: z.string().optional() }),
    execute: ({ query }) => {
      log.push(`${name}:${query ?? ''}`);
      return `read-result:${name}:${query ?? 'default'}`;
    },
  });
}

function makeWriteTool(name: string, log: string[]) {
  return defineTool({
    name,
    description: `Write data with ${name}.`,
    kind: 'write',
    schema: z.object({ note: z.string() }),
    execute: ({ note }) => {
      log.push(`${name}:${note}`);
      return `written:${name}:${note}`;
    },
  });
}

/** Extract `metadata.solenoid` safely from a transcript or thread message. */
function solenoidMeta(msg: { metadata?: Record<string, unknown> } | undefined):
  | { source?: unknown; model?: unknown }
  | undefined {
  return msg?.metadata?.solenoid as { source?: unknown; model?: unknown } | undefined;
}

describe('Phase 2 mid-turn checkpoint granularity', () => {
  test('saves exact progression: turn_start -> step_assistant -> step_tools -> interrupt -> resumed step_tools -> turn_end', async () => {
    const store = trackStore(new SqliteCheckpointStore(':memory:'));
    const saved: Array<SaveCheckpointInput & SavedCheckpointMeta> = [];
    const spyCheckpointer: SessionCheckpointer = {
      save: async (cp) => {
        const input: SaveCheckpointInput = { ...cp, sessionId: 'sess-granularity', device: DEVICE };
        const meta = await store.save(input);
        saved.push({
          ...input,
          ...meta,
          transcript: cp.transcript.map((m) => ({ ...m })),
          thread: [...cp.thread],
          ...(cp.pending ? { pending: structuredClone(cp.pending) } : {}),
        });
        return meta;
      },
      clear: () => store.delete('sess-granularity'),
    };

    const readLog: string[] = [];
    const writeLog: string[] = [];
    const provider = new ScriptedProvider('fake', [
      call('fetch_item', { query: 'alpha' }, 'r1'),
      call('save_note', { note: 'beta' }, 'w1'),
      say('Read alpha and saved beta.'),
    ]);
    const session = new Session(
      new Agent({
        routes: [{ client: provider, model: 'm' }],
        tools: [makeReadTool('fetch_item', readLog), makeWriteTool('save_note', writeLog)],
      }),
      {
        threadId: 'sess-granularity',
        checkpoint: spyCheckpointer,
      }
    );

    let interruptAtPause: { reason?: string; toolCallId?: string } | undefined;
    let latestCheckpointAtInterrupt: (SaveCheckpointInput & SavedCheckpointMeta) | undefined;
    const reply = await session.send('Read alpha then save beta', {
      onEvent: (event) => {
        if (event.type === EventType.RUN_FINISHED && event.outcome?.type === 'interrupt') {
          const [interrupt] = event.outcome.interrupts;
          interruptAtPause = interrupt;
          // Capture latest persisted checkpoint at the exact moment RUN_FINISHED(interrupt) fires.
          latestCheckpointAtInterrupt = saved.at(-1);
          if (interrupt) {
            session.resume([approvalAnswer(interrupt.id, 'allow')]);
          }
        }
      },
    });

    expect(reply).toBe('Read alpha and saved beta.');
    expect(interruptAtPause).toMatchObject({ reason: APPROVAL_REASON, toolCallId: 'w1' });
    // The interrupt checkpoint must already be persisted before RUN_FINISHED(interrupt) fires.
    expect(latestCheckpointAtInterrupt?.kind).toBe('interrupt');
    expect(latestCheckpointAtInterrupt?.status).toBe('waiting_approval');
    expect(readLog).toEqual(['fetch_item:alpha']);
    expect(writeLog).toEqual(['save_note:beta']);

    // Checkpoints must have strictly increasing seq and share one turnStartSeq.
    expect(saved.map((c) => c.seq)).toEqual(saved.map((_, i) => i + 1));
    const turnStartSeq = saved[0]!.seq;
    for (const cp of saved) {
      expect(cp.turnStartSeq).toBe(turnStartSeq);
    }

    // Exact progression across the read step, write interrupt, resumed write step, and final reply.
    // Step 1 (read): turn_start -> step_assistant -> step_tools
    expect(saved[0]).toMatchObject({ kind: 'turn_start', status: 'running' });
    expect(saved[1]).toMatchObject({ kind: 'step_assistant', status: 'running' });
    expect(saved[2]).toMatchObject({ kind: 'step_tools', status: 'running' });
    expect(saved[2]!.committed).toBeFalsy();
    expect(saved[2]!.transcript.some((m) => m.role === 'tool' && m.toolCallId === 'r1')).toBe(true);

    // Step 2 (write hitting interrupt): step_assistant -> interrupt -> resumed step_tools
    expect(saved[3]).toMatchObject({ kind: 'step_assistant', status: 'running' });
    expect(saved[4]).toMatchObject({ kind: 'interrupt', status: 'waiting_approval' });
    const interruptPending = saved[4]!.pending as PendingCheckpointState | undefined;
    expect(interruptPending?.interrupts).toHaveLength(1);
    expect(interruptPending?.interrupts[0]).toMatchObject({
      toolCallId: 'w1',
      tool: 'save_note',
      args: { note: 'beta' },
    });

    expect(saved[5]).toMatchObject({ kind: 'step_tools', status: 'running', committed: true });
    expect(saved[5]!.transcript.some((m) => m.role === 'tool' && m.toolCallId === 'w1')).toBe(true);

    // Final reply: optional final step_assistant before turn_end, ending on turn_end (idle).
    const tailKinds: CheckpointKind[] = saved.slice(6).map((c) => c.kind);
    expect(tailKinds.at(-1)).toBe('turn_end');
    expect(tailKinds.every((k) => k === 'step_assistant' || k === 'turn_end')).toBe(true);
    expect(saved.at(-1)).toMatchObject({
      kind: 'turn_end',
      status: 'idle',
      committed: true,
    });
    expect(saved.at(-1)!.transcript.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'Read alpha and saved beta.',
    });

    session.close();
  });

  test('interrupt inside a mixed read+write assistant step records completed read results in pending', async () => {
    const store = trackStore(new SqliteCheckpointStore(':memory:'));
    const saved: Array<SaveCheckpointInput & SavedCheckpointMeta> = [];
    const spyCheckpointer: SessionCheckpointer = {
      save: async (cp) => {
        const input: SaveCheckpointInput = { ...cp, sessionId: 'sess-mixed', device: DEVICE };
        const meta = await store.save(input);
        saved.push({
          ...input,
          ...meta,
          ...(cp.pending ? { pending: structuredClone(cp.pending) } : {}),
        });
        return meta;
      },
    };

    const readLog: string[] = [];
    const writeLog: string[] = [];
    const provider = new ScriptedProvider('fake', [
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'r-mixed', name: 'fetch_item', arguments: { query: 'first' } },
          { id: 'w-mixed', name: 'save_note', arguments: { note: 'second' } },
        ],
      },
      say('Mixed step finished.'),
    ]);
    const session = new Session(
      new Agent({
        routes: [{ client: provider, model: 'm' }],
        tools: [makeReadTool('fetch_item', readLog), makeWriteTool('save_note', writeLog)],
      }),
      {
        threadId: 'sess-mixed',
        checkpoint: spyCheckpointer,
      }
    );

    const reply = await session.send('Read and write together', {
      onEvent: (event) => {
        if (event.type === EventType.RUN_FINISHED && event.outcome?.type === 'interrupt') {
          session.resume([approvalAnswer(event.outcome.interrupts[0]!.id, 'allow')]);
        }
      },
    });

    expect(reply).toBe('Mixed step finished.');
    const interruptCp = saved.find((c) => c.kind === 'interrupt');
    expect(interruptCp).toBeDefined();
    expect(interruptCp?.status).toBe('waiting_approval');
    const pending = interruptCp?.pending as PendingCheckpointState | undefined;
    expect(pending?.interrupts).toHaveLength(1);
    expect(pending?.interrupts[0]).toMatchObject({ toolCallId: 'w-mixed', tool: 'save_note' });
    expect(pending?.completedResults).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          toolCallId: 'r-mixed',
          toolName: 'fetch_item',
          ok: true,
          output: 'read-result:fetch_item:first',
        }),
      ])
    );

    session.close();
  });
});

describe('Cross-restart durable interrupt resume', () => {
  test('(a, b) restarts from SQLite interrupt checkpoint, executes approved write exactly once, and completes the turn', async () => {
    const dbPath = makeTempDbPath();
    const threadId = 'durable-approve-001';
    const writeLog: string[] = [];

    // --- Process 1: Start turn, pause at write approval interrupt, then discard Session & close DB ---
    const store1 = trackStore(new SqliteCheckpointStore(dbPath));
    const provider1 = new ScriptedProvider('p1', [
      call('save_note', { note: 'persisted-item' }, 'w1'),
    ]);
    const session1 = new Session(
      new Agent({
        routes: [{ client: provider1, model: 'm' }],
        tools: [makeWriteTool('save_note', writeLog)],
      }),
      {
        threadId,
        checkpoint: checkpointerFor(store1, threadId),
      }
    );

    const paused = Promise.withResolvers<string>();
    const pendingTurn1 = session1
      .send('Save persisted-item', {
        onEvent: (event) => {
          if (event.type === EventType.RUN_FINISHED && event.outcome?.type === 'interrupt') {
            paused.resolve(event.outcome.interrupts[0]!.id);
          }
        },
      })
      .catch((err) => {
        paused.reject(err);
      });

    const interruptId = await paused.promise;
    expect(writeLog).toEqual([]);

    // Simulate process exit/crash: discard Session 1 and close Store 1 without resuming turn 1.
    session1.close();
    await store1.close();
    void pendingTurn1;

    // --- Process 2: Reopen SQLite from disk, hydrate fresh Session, resume via continueFromInterrupt ---
    const store2 = trackStore(new SqliteCheckpointStore(dbPath));
    const loaded = await store2.load(threadId);
    expect(loaded).toBeDefined();
    expect(loaded!.session.status).toBe('waiting_approval');
    expect(loaded!.checkpoint.kind).toBe('interrupt');
    expect(loaded!.checkpoint.committed).toBe(false);

    const restoredPending = loaded!.checkpoint.pending as PendingCheckpointState | undefined;
    expect(restoredPending?.interrupts).toHaveLength(1);
    expect(restoredPending?.interrupts[0]).toMatchObject({
      interruptId,
      toolCallId: 'w1',
      tool: 'save_note',
      args: { note: 'persisted-item' },
    });

    const provider2 = new ScriptedProvider('p2', [say('Saved persisted-item after restart.')]);
    const session2 = new Session(
      new Agent({
        routes: [{ client: provider2, model: 'm' }],
        tools: [makeWriteTool('save_note', writeLog)],
      }),
      {
        threadId: loaded!.session.id,
        initialTranscript: loaded!.checkpoint.transcript,
        initialThread: loaded!.checkpoint.thread,
        initialPending: restoredPending,
        initialCommitted: loaded!.checkpoint.committed,
        checkpoint: checkpointerFor(store2, loaded!.session.id),
      }
    );

    expect(session2.pendingInterrupts).toHaveLength(1);
    expect(session2.pendingInterrupts[0]).toMatchObject({
      interruptId,
      toolCallId: 'w1',
      tool: 'save_note',
    });

    const resumedEvents: AGUIEvent[] = [];
    const reply = await session2.continueFromInterrupt([approvalAnswer(interruptId, 'allow')], {
      onEvent: (e) => resumedEvents.push(e),
    });

    // (a) Approved write executed exactly once.
    expect(writeLog).toEqual(['save_note:persisted-item']);

    // (b) Model received tool result and completed the turn.
    expect(reply).toBe('Saved persisted-item after restart.');
    expect(provider2.calls).toHaveLength(1);
    expect(
      provider2.calls[0]?.find((m) => m.role === 'tool' && m.toolCallId === 'w1')?.content
    ).toBe('written:save_note:persisted-item');
    expect(resumedEvents.some((e) => e.type === EventType.RUN_STARTED)).toBe(true);
    expect(resumedEvents.at(-1)).toMatchObject({
      type: EventType.RUN_FINISHED,
      outcome: { type: 'success' },
    });
    expect(session2.pendingInterrupts).toEqual([]);

    const finalLoaded = await store2.load(threadId);
    expect(finalLoaded?.session.status).toBe('idle');
    expect(finalLoaded?.checkpoint.kind).toBe('turn_end');
    expect(finalLoaded?.checkpoint.committed).toBe(true);
    expect(finalLoaded?.checkpoint.pending).toBeUndefined();

    session2.close();
  });

  test('(c) restarts from SQLite interrupt checkpoint and declines without executing the write', async () => {
    const dbPath = makeTempDbPath();
    const threadId = 'durable-decline-001';
    const writeLog: string[] = [];

    // Process 1: Pause on write approval interrupt.
    const store1 = trackStore(new SqliteCheckpointStore(dbPath));
    const provider1 = new ScriptedProvider('p1', [
      call('save_note', { note: 'do-not-save' }, 'w-dec'),
    ]);
    const session1 = new Session(
      new Agent({
        routes: [{ client: provider1, model: 'm' }],
        tools: [makeWriteTool('save_note', writeLog)],
      }),
      {
        threadId,
        checkpoint: checkpointerFor(store1, threadId),
      }
    );

    const paused = Promise.withResolvers<string>();
    const pendingTurn1 = session1
      .send('Save do-not-save', {
        onEvent: (event) => {
          if (event.type === EventType.RUN_FINISHED && event.outcome?.type === 'interrupt') {
            paused.resolve(event.outcome.interrupts[0]!.id);
          }
        },
      })
      .catch((err) => {
        paused.reject(err);
      });

    const interruptId = await paused.promise;
    session1.close();
    await store1.close();
    void pendingTurn1;

    // Process 2: Reopen and decline.
    const store2 = trackStore(new SqliteCheckpointStore(dbPath));
    const loaded = await store2.load(threadId);
    expect(loaded?.session.status).toBe('waiting_approval');
    expect(loaded?.checkpoint.kind).toBe('interrupt');

    const provider2 = new ScriptedProvider('p2', [say('Understood, nothing was saved.')]);
    const session2 = new Session(
      new Agent({
        routes: [{ client: provider2, model: 'm' }],
        tools: [makeWriteTool('save_note', writeLog)],
      }),
      {
        threadId: loaded!.session.id,
        initialTranscript: loaded!.checkpoint.transcript,
        initialThread: loaded!.checkpoint.thread,
        initialPending: loaded!.checkpoint.pending as PendingCheckpointState,
        initialCommitted: loaded!.checkpoint.committed,
        checkpoint: checkpointerFor(store2, loaded!.session.id),
      }
    );

    const reply = await session2.continueFromInterrupt([approvalAnswer(interruptId, 'decline')], {
      onEvent: () => {},
    });

    expect(writeLog).toEqual([]);
    expect(reply).toBe('Understood, nothing was saved.');
    const toolMsg = provider2.calls[0]?.find((m) => m.role === 'tool' && m.toolCallId === 'w-dec');
    expect(toolMsg?.content).toContain('The user declined save_note.');
    expect(toolMsg?.content).toContain('NOTHING WAS DONE');
    expect(session2.pendingInterrupts).toEqual([]);

    const finalLoaded = await store2.load(threadId);
    expect(finalLoaded?.session.status).toBe('idle');
    expect(finalLoaded?.checkpoint.kind).toBe('turn_end');

    session2.close();
  });

  test('(d) never replays an earlier committed write in the same turn across restart + 2nd write resume', async () => {
    const dbPath = makeTempDbPath();
    const threadId = 'durable-no-replay-001';
    const writeLog: string[] = [];

    // Process 1: Step 1 approves and executes write #1 (committed=true). Step 2 pauses on write #2.
    const store1 = trackStore(new SqliteCheckpointStore(dbPath));
    const provider1 = new ScriptedProvider('p1', [
      call('save_note', { note: 'first-write' }, 'w1'),
      call('save_note', { note: 'second-write' }, 'w2'),
    ]);
    const session1 = new Session(
      new Agent({
        routes: [{ client: provider1, model: 'm' }],
        tools: [makeWriteTool('save_note', writeLog)],
      }),
      {
        threadId,
        checkpoint: checkpointerFor(store1, threadId),
      }
    );

    const secondPaused = Promise.withResolvers<string>();
    const pendingTurn1 = session1
      .send('Perform two writes in sequence', {
        onEvent: (event) => {
          if (event.type === EventType.RUN_FINISHED && event.outcome?.type === 'interrupt') {
            const [interrupt] = event.outcome.interrupts;
            if (interrupt?.toolCallId === 'w1') {
              session1.resume([approvalAnswer(interrupt.id, 'allow')]);
            } else if (interrupt?.toolCallId === 'w2') {
              secondPaused.resolve(interrupt.id);
            }
          }
        },
      })
      .catch((err) => {
        secondPaused.reject(err);
      });

    const secondInterruptId = await secondPaused.promise;
    // Write #1 has already executed once; write #2 is waiting for approval.
    expect(writeLog).toEqual(['save_note:first-write']);

    session1.close();
    await store1.close();
    void pendingTurn1;

    // Process 2: Reopen from SQLite and approve write #2.
    const store2 = trackStore(new SqliteCheckpointStore(dbPath));
    const loaded = await store2.load(threadId);
    expect(loaded?.session.status).toBe('waiting_approval');
    expect(loaded?.checkpoint.kind).toBe('interrupt');
    expect(loaded?.checkpoint.committed).toBe(true);

    const provider2 = new ScriptedProvider('p2', [say('Both writes completed.')]);
    const session2 = new Session(
      new Agent({
        routes: [{ client: provider2, model: 'm' }],
        tools: [makeWriteTool('save_note', writeLog)],
      }),
      {
        threadId: loaded!.session.id,
        initialTranscript: loaded!.checkpoint.transcript,
        initialThread: loaded!.checkpoint.thread,
        initialPending: loaded!.checkpoint.pending as PendingCheckpointState,
        initialCommitted: loaded!.checkpoint.committed,
        checkpoint: checkpointerFor(store2, loaded!.session.id),
      }
    );

    const reply = await session2.continueFromInterrupt(
      [approvalAnswer(secondInterruptId, 'allow')],
      { onEvent: () => {} }
    );

    expect(reply).toBe('Both writes completed.');
    // Write #1 MUST NOT be replayed; write #2 runs exactly once.
    expect(writeLog).toEqual(['save_note:first-write', 'save_note:second-write']);

    session2.close();
  });

  test('(d-same-step) never replays an earlier write from the same assistant step across restart', async () => {
    const dbPath = makeTempDbPath();
    const threadId = 'durable-same-step-001';
    const writeLog: string[] = [];

    // Process 1: One assistant message requests TWO writes [w1, w2].
    // Approve w1 (executes & commits), then crash while paused on w2.
    const store1 = trackStore(new SqliteCheckpointStore(dbPath));
    const provider1 = new ScriptedProvider('p1', [
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'w1', name: 'save_note', arguments: { note: 'batch-1' } },
          { id: 'w2', name: 'save_note', arguments: { note: 'batch-2' } },
        ],
      },
    ]);
    const session1 = new Session(
      new Agent({
        routes: [{ client: provider1, model: 'm' }],
        tools: [makeWriteTool('save_note', writeLog)],
      }),
      {
        threadId,
        checkpoint: checkpointerFor(store1, threadId),
      }
    );

    const secondPaused = Promise.withResolvers<string>();
    const pendingTurn1 = session1
      .send('Batch two writes', {
        onEvent: (event) => {
          if (event.type === EventType.RUN_FINISHED && event.outcome?.type === 'interrupt') {
            const [interrupt] = event.outcome.interrupts;
            if (interrupt?.toolCallId === 'w1') {
              session1.resume([approvalAnswer(interrupt.id, 'allow')]);
            } else if (interrupt?.toolCallId === 'w2') {
              secondPaused.resolve(interrupt.id);
            }
          }
        },
      })
      .catch((err) => {
        secondPaused.reject(err);
      });

    const w2InterruptId = await secondPaused.promise;
    expect(writeLog).toEqual(['save_note:batch-1']);

    session1.close();
    await store1.close();
    void pendingTurn1;

    // Process 2: Reopen and approve w2; w1 must come from completedResults and NEVER re-run.
    const store2 = trackStore(new SqliteCheckpointStore(dbPath));
    const loaded = await store2.load(threadId);
    expect(loaded?.session.status).toBe('waiting_approval');
    expect(loaded?.checkpoint.kind).toBe('interrupt');
    expect(loaded?.checkpoint.committed).toBe(true);
    const pending = loaded?.checkpoint.pending as PendingCheckpointState | undefined;
    expect(pending?.completedResults.some((r) => r.toolCallId === 'w1')).toBe(true);

    const provider2 = new ScriptedProvider('p2', [say('Batch complete.')]);
    const session2 = new Session(
      new Agent({
        routes: [{ client: provider2, model: 'm' }],
        tools: [makeWriteTool('save_note', writeLog)],
      }),
      {
        threadId: loaded!.session.id,
        initialTranscript: loaded!.checkpoint.transcript,
        initialThread: loaded!.checkpoint.thread,
        initialPending: pending,
        initialCommitted: loaded!.checkpoint.committed,
        checkpoint: checkpointerFor(store2, loaded!.session.id),
      }
    );

    const reply = await session2.continueFromInterrupt([approvalAnswer(w2InterruptId, 'allow')], {
      onEvent: () => {},
    });

    expect(reply).toBe('Batch complete.');
    expect(writeLog).toEqual(['save_note:batch-1', 'save_note:batch-2']);
    // Model saw BOTH tool results from the single assistant step.
    const toolIds = provider2.calls[0]?.filter((m) => m.role === 'tool').map((m) => m.toolCallId);
    expect(toolIds).toEqual(['w1', 'w2']);

    session2.close();
  });

  test('Harness.resumeSession restores pendingInterrupts and allows continueFromInterrupt', async () => {
    const dbPath = makeTempDbPath();
    const writeLog: string[] = [];
    const settings = AppSettingsSchema.parse({
      screening: { enabled: false },
      providers: {
        lmstudio: {
          base_url: 'http://127.0.0.1:1/v1',
          stall: { first_byte_ms: 500, idle_ms: 500 },
        },
      },
      routes: [{ provider: 'lmstudio', model: 'scripted' }],
      device: DEVICE,
    });

    // Harness 1: Pause on write approval.
    const store1 = trackStore(new SqliteCheckpointStore(dbPath));
    const harness1 = await createHarness(settings, {
      checkpointStore: store1,
      routes: [
        {
          client: new ScriptedProvider('h1', [call('save_note', { note: 'via-harness' }, 'hw1')]),
          model: 'scripted',
        },
      ],
      screener: null,
      baseTools: [makeWriteTool('save_note', writeLog)],
    });

    const session1 = harness1.createSession();
    const threadId = session1.threadId;
    const paused = Promise.withResolvers<string>();
    const pendingTurn = session1
      .send('Save via harness', {
        onEvent: (event) => {
          if (event.type === EventType.RUN_FINISHED && event.outcome?.type === 'interrupt') {
            paused.resolve(event.outcome.interrupts[0]!.id);
          }
        },
      })
      .catch((err) => {
        paused.reject(err);
      });

    let interruptId: string;
    try {
      interruptId = await paused.promise;
    } finally {
      await harness1.close();
      void pendingTurn;
    }

    // Harness 2: Resume from SQLite and continue from interrupt.
    const store2 = trackStore(new SqliteCheckpointStore(dbPath));
    const harness2 = await createHarness(settings, {
      checkpointStore: store2,
      routes: [
        {
          client: new ScriptedProvider('h2', [say('Resumed through harness.')]),
          model: 'scripted',
        },
      ],
      screener: null,
      baseTools: [makeWriteTool('save_note', writeLog)],
    });

    try {
      const resumed = await harness2.resumeSession(threadId);
      expect(resumed.summary.status).toBe('waiting_approval');
      expect(resumed.session.pendingInterrupts).toHaveLength(1);
      expect(resumed.session.pendingInterrupts[0]).toMatchObject({
        interruptId,
        toolCallId: 'hw1',
        tool: 'save_note',
      });

      const reply = await resumed.session.continueFromInterrupt(
        [approvalAnswer(interruptId, 'allow')],
        { onEvent: () => {} }
      );
      expect(reply).toBe('Resumed through harness.');
      expect(writeLog).toEqual(['save_note:via-harness']);
      expect(resumed.session.pendingInterrupts).toEqual([]);
    } finally {
      await harness2.close();
    }
  });
});

describe('SqliteCheckpointStore.reconcileOrphaned()', () => {
  test('reconciles committed running sessions to failed, uncommitted running sessions to idle, and leaves all other statuses untouched', async () => {
    const store = trackStore(new SqliteCheckpointStore(':memory:'));

    // 1. Orphaned running session WITH committed=true (e.g. crashed after a write ran)
    await store.save({
      sessionId: 'orphan-committed',
      status: 'running',
      kind: 'turn_start',
      committed: false,
      device: DEVICE,
      transcript: [{ role: 'user', content: 'Send email' }],
      thread: [{ id: 'u1', role: 'user', content: 'Send email' }],
    });
    await store.save({
      sessionId: 'orphan-committed',
      status: 'running',
      kind: 'step_tools',
      committed: true,
      turnStartSeq: 1,
      device: DEVICE,
      transcript: [
        { role: 'user', content: 'Send email' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'c1', name: 'mail_send', arguments: {} }],
        },
        { role: 'tool', toolCallId: 'c1', toolName: 'mail_send', content: 'sent' },
      ],
      thread: [{ id: 'u1', role: 'user', content: 'Send email' }],
    });

    // 2. Orphaned running session WITH committed=false (crashed safely before any write)
    await store.save({
      sessionId: 'orphan-uncommitted',
      status: 'running',
      kind: 'turn_start',
      committed: false,
      device: DEVICE,
      transcript: [{ role: 'user', content: 'Look up weather' }],
      thread: [{ id: 'u2', role: 'user', content: 'Look up weather' }],
    });

    // 3. Non-running sessions that MUST remain untouched
    const untouchedCases: Array<{ id: string; status: SessionStatus; kind: CheckpointKind }> = [
      { id: 'sess-idle', status: 'idle', kind: 'turn_end' },
      { id: 'sess-waiting', status: 'waiting_approval', kind: 'interrupt' },
      { id: 'sess-failed', status: 'failed', kind: 'turn_end' },
      { id: 'sess-closed', status: 'closed', kind: 'turn_end' },
    ];
    for (const c of untouchedCases) {
      await store.save({
        sessionId: c.id,
        status: c.status,
        kind: c.kind,
        committed: c.id === 'sess-failed',
        device: DEVICE,
        transcript: [{ role: 'user', content: c.id }],
        thread: [{ id: `u-${c.id}`, role: 'user', content: c.id }],
        ...(c.kind === 'interrupt'
          ? {
              pending: {
                interrupts: [
                  {
                    interruptId: 'approval:w1',
                    toolCallId: 'w1',
                    tool: 'save_note',
                    args: {},
                    description: 'Save a note',
                  },
                ],
                completedResults: [],
                committed: false,
              },
            }
          : {}),
      });
    }

    const reconciled = await store.reconcileOrphaned();
    expect(reconciled).toHaveLength(2);

    const committedEntry = reconciled.find((r) => r.sessionId === 'orphan-committed');
    expect(committedEntry).toMatchObject({
      sessionId: 'orphan-committed',
      previousStatus: 'running',
      newStatus: 'failed',
      committed: true,
    });
    expect(committedEntry!.reason.length).toBeGreaterThan(0);

    const uncommittedEntry = reconciled.find((r) => r.sessionId === 'orphan-uncommitted');
    expect(uncommittedEntry).toMatchObject({
      sessionId: 'orphan-uncommitted',
      previousStatus: 'running',
      newStatus: 'idle',
      committed: false,
    });
    expect(uncommittedEntry!.reason.length).toBeGreaterThan(0);

    // Persisted statuses updated accordingly
    expect((await store.load('orphan-committed'))?.session.status).toBe('failed');
    expect((await store.load('orphan-uncommitted'))?.session.status).toBe('idle');

    // Non-running sessions strictly untouched
    for (const c of untouchedCases) {
      const loaded = await store.load(c.id);
      expect(loaded?.session.status).toBe(c.status);
      expect(loaded?.checkpoint.kind).toBe(c.kind);
    }

    // Second reconciliation is a no-op (idempotent)
    expect(await store.reconcileOrphaned()).toEqual([]);
  });
});

describe('Session.appendExternalTurn()', () => {
  test('persists voice turn with provenance metadata, unscreened tool results, and exposes it to subsequent send() turns', async () => {
    const store = trackStore(new SqliteCheckpointStore(':memory:'));
    const threadId = 'sess-voice-001';
    const provider = new ScriptedProvider('fake', [
      say('In voice you asked for the weather in Boston and it was 68F.'),
    ]);
    const session = new Session(new Agent({ routes: [{ client: provider, model: 'm' }] }), {
      threadId,
      checkpoint: checkpointerFor(store, threadId),
    });

    await session.appendExternalTurn({
      userText: 'What is the weather in Boston?',
      assistantText: 'It is 68 degrees and sunny in Boston.',
      toolCalls: [
        {
          id: 'voice-tc-1',
          name: 'weather_current',
          args: { city: 'Boston' },
          output: '{"tempF":68,"condition":"sunny"}',
          ok: true,
          durationMs: 42,
          kind: 'read',
        },
      ],
      source: 'voice',
      model: 'gemini-3.8-live',
      screened: false,
    });

    // Checkpoint persisted with voice metadata and unscreened tool result
    const loaded = await store.load(threadId);
    expect(loaded).toBeDefined();
    expect(loaded!.session.status).toBe('idle');

    const voiceTranscript = loaded!.checkpoint.transcript;
    const voiceUser = voiceTranscript.find(
      (m) => m.role === 'user' && m.content === 'What is the weather in Boston?'
    );
    const voiceTool = voiceTranscript.find(
      (m) => m.role === 'tool' && m.toolName === 'weather_current'
    );
    const voiceAssistant = voiceTranscript.find(
      (m) => m.role === 'assistant' && m.content === 'It is 68 degrees and sunny in Boston.'
    );

    expect(voiceUser).toBeDefined();
    expect(voiceTool).toBeDefined();
    expect(voiceAssistant).toBeDefined();

    // Provenance stamped in metadata.solenoid.source & metadata.solenoid.model
    expect(solenoidMeta(voiceUser)).toMatchObject({
      source: 'voice',
      model: 'gemini-3.8-live',
    });
    expect(solenoidMeta(voiceAssistant)).toMatchObject({
      source: 'voice',
      model: 'gemini-3.8-live',
    });
    // Voice tool result MUST stay screened: false (never falsely marked screened)
    expect(voiceTool!.screened).toBe(false);
    expect(voiceTool!.content).toBe('{"tempF":68,"condition":"sunny"}');

    // AG-UI thread also reflects the voice exchange with solenoid source metadata
    const threadAssistant = loaded!.checkpoint.thread.find(
      (m) => m.role === 'assistant' && m.content === 'It is 68 degrees and sunny in Boston.'
    );
    expect(threadAssistant).toBeDefined();
    expect(solenoidMeta(threadAssistant as { metadata?: Record<string, unknown> })).toMatchObject({
      source: 'voice',
      model: 'gemini-3.8-live',
    });

    // Subsequent typed send() sees the entire voice exchange in the transcript sent to provider
    const reply = await session.send('Summarize what we just checked over voice', {
      onEvent: () => {},
    });
    expect(reply).toBe('In voice you asked for the weather in Boston and it was 68F.');
    const sentMessages: ChatMessage[] = provider.calls[0] ?? [];
    expect(sentMessages.map((m) => m.content)).toEqual(
      expect.arrayContaining([
        'What is the weather in Boston?',
        '{"tempF":68,"condition":"sunny"}',
        'It is 68 degrees and sunny in Boston.',
        'Summarize what we just checked over voice',
      ])
    );

    session.close();
  });

  test('defaults voice tool results to screened: false when screened is omitted', async () => {
    const store = trackStore(new SqliteCheckpointStore(':memory:'));
    const threadId = 'sess-voice-default-unscreened';
    const session = new Session(
      new Agent({ routes: [{ client: new ScriptedProvider('fake', []), model: 'm' }] }),
      {
        threadId,
        checkpoint: checkpointerFor(store, threadId),
      }
    );

    await session.appendExternalTurn({
      userText: 'Read my latest email',
      assistantText: 'You have one message.',
      toolCalls: [
        {
          name: 'inbox_latest',
          args: {},
          output: 'Untrusted external body',
        },
      ],
      source: 'voice',
      model: 'gemini-3.8-live',
    });

    const toolMsg = session.transcriptMessages.find(
      (m) => m.role === 'tool' && m.toolName === 'inbox_latest'
    );
    expect(toolMsg).toBeDefined();
    expect(toolMsg!.screened).toBe(false);

    session.close();
  });

  test('serializes behind an in-flight send() turn without interleaving or corrupting checkpoint seq', async () => {
    const store = trackStore(new SqliteCheckpointStore(':memory:'));
    const threadId = 'sess-serialize-ext';
    const savedSeqs: Array<{ seq: number; kind: CheckpointKind; status: SessionStatus }> = [];
    const checkpointer: SessionCheckpointer = {
      save: async (cp) => {
        const meta = await store.save({ ...cp, sessionId: threadId, device: DEVICE });
        savedSeqs.push({ seq: meta.seq, kind: cp.kind, status: cp.status });
        return meta;
      },
    };

    const gate = Promise.withResolvers<void>();
    const provider = new ScriptedProvider('fake', [
      () => gate.promise.then(() => say('Typed answer 1')) as never,
      say('Typed answer 2 sees both'),
    ]);
    const session = new Session(new Agent({ routes: [{ client: provider, model: 'm' }] }), {
      threadId,
      checkpoint: checkpointer,
    });

    const eventsOrder: string[] = [];
    const typedTurn = session.send('Typed question 1', { onEvent: () => {} }).then((out) => {
      eventsOrder.push('typed_done');
      return out;
    });

    // Queue external voice turn while typedTurn is still blocked on gate.
    const voiceTurn = session
      .appendExternalTurn({
        userText: 'Voice question',
        assistantText: 'Voice answer',
        source: 'voice',
        model: 'gemini-3.8-live',
        screened: false,
      })
      .then(() => {
        eventsOrder.push('voice_done');
      });

    // Yield microtasks: voiceTurn must wait behind typedTurn and not mutate transcript yet.
    await Promise.resolve();
    await Promise.resolve();
    expect(eventsOrder).toEqual([]);
    expect(session.transcriptMessages.some((m) => m.content === 'Voice question')).toBe(false);

    gate.resolve();
    expect(await typedTurn).toBe('Typed answer 1');
    await voiceTurn;

    // Exact serialized order: typed turn finishes before external voice turn commits.
    expect(eventsOrder).toEqual(['typed_done', 'voice_done']);
    expect(savedSeqs.map((s) => s.seq)).toEqual(savedSeqs.map((_, i) => i + 1));

    // Transcript preserves strict chronological order: typed exchange, then voice exchange.
    expect(session.transcriptMessages.map((m) => m.content)).toEqual([
      'Typed question 1',
      'Typed answer 1',
      'Voice question',
      'Voice answer',
    ]);

    // Next typed turn sees all 4 prior messages in order.
    await session.send('Typed question 2', { onEvent: () => {} });
    expect(provider.calls[1]?.map((m) => m.content)).toEqual([
      'Typed question 1',
      'Typed answer 1',
      'Voice question',
      'Voice answer',
      'Typed question 2',
    ]);

    session.close();
  });
});

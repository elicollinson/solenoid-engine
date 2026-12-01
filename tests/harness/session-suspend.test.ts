/**
 * Suspending a session and carrying it on.
 *
 * What these guard: a turn that stops at a checkpoint saves nothing after it;
 * opening the session again from that checkpoint finishes the turn without
 * repeating a tool call that already ran; and a message can carry images,
 * metadata and a schema without the thread or the checkpoint holding what
 * they should not.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { AGUIEvent } from '@ag-ui/core';
import { z } from 'zod';
import { AppSettingsSchema } from '../../src/config/index.js';
import { type ChatMessage, defineTool } from '../../src/core/index.js';
import {
  type Harness,
  SessionSuspendedError,
  SqliteCheckpointStore,
  approvalAnswer,
  createHarness,
} from '../../src/harness/index.js';
import { ScriptedProvider, type Step, call, say } from '../helpers/scripted-provider.js';

const settings = AppSettingsSchema.parse({
  screening: { enabled: false },
  checkpoints: { enabled: true },
});
const harnesses: Harness[] = [];
afterEach(async () => {
  while (harnesses.length) await harnesses.pop()!.close();
});

const noEvents = { onEvent: (_event: AGUIEvent) => {} };

function tools(log: string[]) {
  return [
    defineTool({
      name: 'notes_read',
      description: 'Read the notes that are kept for this test.',
      kind: 'read',
      schema: z.object({ q: z.string().optional() }),
      execute: ({ q }) => {
        log.push(`read:${q ?? ''}`);
        return `notes for ${q ?? 'everything'}`;
      },
    }),
    defineTool({
      name: 'notes_save',
      description: 'Save one note to the notes kept for this test.',
      kind: 'write',
      schema: z.object({ note: z.string() }),
      execute: ({ note }) => {
        log.push(`save:${note}`);
        return `saved ${note}`;
      },
    }),
  ];
}

async function harness(store: SqliteCheckpointStore, steps: Step[], log: string[]) {
  const provider = new ScriptedProvider('scripted', steps);
  const built = await createHarness(settings, {
    checkpointStore: store,
    routes: [{ client: provider, model: 'scripted' }],
    screener: null,
    baseTools: tools(log),
  });
  harnesses.push(built);
  return { harness: built, provider };
}

describe('suspending at an interrupt', () => {
  test('the interrupt checkpoint is the last thing saved, and the turn rejects as suspended', async () => {
    const store = new SqliteCheckpointStore(':memory:');
    const log: string[] = [];
    const { harness: h } = await harness(store, [call('notes_save', { note: 'a' }, 'w1')], log);
    const session = h.createSession({ onInterrupt: () => 'suspend' }, { threadId: 'run-1' });

    const error = await session.send('Save a note', noEvents).catch((e) => e);
    expect(error).toBeInstanceOf(SessionSuspendedError);
    expect((error as SessionSuspendedError).at).toBe('interrupt');
    expect((error as SessionSuspendedError).interrupt).toMatchObject({
      tool: 'notes_save',
      toolCallId: 'w1',
    });
    expect(log).toEqual([]);

    const saved = await store.load('run-1');
    expect(saved?.checkpoint.kind).toBe('interrupt');
    expect(saved?.session.status).toBe('waiting_approval');
  });

  test('opened again and allowed, the write runs once and the turn finishes', async () => {
    const store = new SqliteCheckpointStore(':memory:');
    const log: string[] = [];
    const first = await harness(store, [call('notes_save', { note: 'a' }, 'w1')], log);
    const paused = (await first.harness
      .createSession({ onInterrupt: () => 'suspend' }, { threadId: 'run-1' })
      .send('Save a note', noEvents)
      .catch((e) => e)) as SessionSuspendedError;

    const second = await harness(store, [say('Saved it.')], log);
    const resumed = await second.harness.resumeSession('run-1', { onInterrupt: () => 'suspend' });
    const answer = await resumed.session.continueFromInterrupt(
      [approvalAnswer(paused.interrupt!.interruptId, 'allow')],
      noEvents
    );
    expect(answer).toBe('Saved it.');
    expect(log).toEqual(['save:a']);
    expect((await store.load('run-1'))?.session.status).toBe('idle');
  });

  test('a read that finished before the pause is not run again on resume', async () => {
    const store = new SqliteCheckpointStore(':memory:');
    const log: string[] = [];
    const both: ChatMessage = {
      role: 'assistant',
      content: '',
      toolCalls: [
        { id: 'r1', name: 'notes_read', arguments: { q: 'x' } },
        { id: 'w1', name: 'notes_save', arguments: { note: 'a' } },
      ],
    };
    const first = await harness(store, [both], log);
    const paused = (await first.harness
      .createSession({ onInterrupt: () => 'suspend' }, { threadId: 'run-1' })
      .send('Read then save', noEvents)
      .catch((e) => e)) as SessionSuspendedError;
    expect(log).toEqual(['read:x']);

    const second = await harness(store, [say('Done.')], log);
    const resumed = await second.harness.resumeSession('run-1');
    await resumed.session.continueFromInterrupt(
      [approvalAnswer(paused.interrupt!.interruptId, 'allow')],
      noEvents
    );
    expect(log).toEqual(['read:x', 'save:a']);
  });

  test('waiting is still the default: without onInterrupt the turn holds for resume', async () => {
    const store = new SqliteCheckpointStore(':memory:');
    const log: string[] = [];
    const { harness: h } = await harness(
      store,
      [call('notes_save', { note: 'a' }, 'w1'), say('ok')],
      log
    );
    const session = h.createSession();
    const turn = session.send('Save', {
      onEvent: (event) => {
        if (event.type === 'RUN_FINISHED' && event.outcome?.type === 'interrupt') {
          session.resume([approvalAnswer(event.outcome.interrupts[0]!.id, 'allow')]);
        }
      },
    });
    expect(await turn).toBe('ok');
    expect(log).toEqual(['save:a']);
  });
});

describe('suspending at a step boundary', () => {
  test('the step in progress finishes, its checkpoint is the last word, and continueTurn carries on', async () => {
    const store = new SqliteCheckpointStore(':memory:');
    const log: string[] = [];
    const { harness: h } = await harness(
      store,
      [call('notes_read', { q: 'one' }, 'r1'), say('never reached')],
      log
    );
    const session = h.createSession({}, { threadId: 'run-2' });
    const turn = session.send('Read twice', {
      onEvent: (event) => {
        if (event.type === 'TOOL_CALL_START') session.requestSuspend();
      },
    });
    const error = await turn.catch((e) => e);
    expect(error).toBeInstanceOf(SessionSuspendedError);
    expect((error as SessionSuspendedError).at).toBe('step');
    expect(log).toEqual(['read:one']);

    const saved = await store.load('run-2');
    expect(saved?.checkpoint.kind).toBe('step_tools');
    expect(saved?.session.status).toBe('idle');
    expect(saved?.checkpoint.transcript.at(-1)).toMatchObject({ role: 'tool', toolCallId: 'r1' });

    const next = await harness(store, [say('Carried on.')], log);
    const resumed = await next.harness.resumeSession('run-2');
    expect(await resumed.session.continueTurn(noEvents)).toBe('Carried on.');
    // The finished read is in the transcript, so the model was not asked for it again.
    expect(log).toEqual(['read:one']);
    expect(next.provider.calls[0]!.some((m) => m.role === 'tool' && m.toolCallId === 'r1')).toBe(
      true
    );
  });

  test('a turn that answers before another step simply ends', async () => {
    const store = new SqliteCheckpointStore(':memory:');
    const { harness: h } = await harness(store, [say('Short answer.')], []);
    const session = h.createSession({}, { threadId: 'run-3' });
    const turn = session.send('Hello', noEvents);
    session.requestSuspend();
    expect(await turn).toBe('Short answer.');
    expect((await store.load('run-3'))?.checkpoint.kind).toBe('turn_end');
  });
});

describe('carrying on a turn cut off mid-step', () => {
  test('a step whose calls never finished is dropped and asked for again', async () => {
    const store = new SqliteCheckpointStore(':memory:');
    // As a crash leaves it: the assistant asked for a tool and nothing answered.
    await store.save({
      sessionId: 'run-4',
      status: 'running',
      kind: 'step_assistant',
      device: settings.device,
      transcript: [
        { role: 'user', content: 'Read the notes', origin: 'agent' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'r1', name: 'notes_read', arguments: { q: 'x' } }],
        },
      ],
      thread: [],
    });
    const log: string[] = [];
    const { harness: h, provider } = await harness(
      store,
      [call('notes_read', { q: 'x' }, 'r2'), say('Read them.')],
      log
    );
    const resumed = await h.resumeSession('run-4');
    expect(await resumed.session.continueTurn(noEvents)).toBe('Read them.');
    expect(log).toEqual(['read:x']);
    // The model was shown the task alone, without the half-made step.
    expect(provider.calls[0]!.filter((m) => m.role === 'assistant')).toEqual([]);
  });

  test('a session whose turn had ended has nothing to continue', async () => {
    const store = new SqliteCheckpointStore(':memory:');
    const { harness: h } = await harness(store, [say('Done.')], []);
    const session = h.createSession({}, { threadId: 'run-5' });
    await session.send('Hello', noEvents);
    const resumed = await h.resumeSession('run-5');
    await expect(resumed.session.continueTurn(noEvents)).rejects.toThrow(/Nothing to continue/);
  });
});

describe('what a message can carry', () => {
  test('images reach the model, and the thread shows the text it was given instead', async () => {
    const store = new SqliteCheckpointStore(':memory:');
    const { harness: h, provider } = await harness(store, [say('A cat.')], []);
    const session = h.createSession({}, { threadId: 'run-6' });
    await session.send('Describe the image, which is private text', {
      ...noEvents,
      images: [{ mimeType: 'image/png', data: 'AAAA' }],
      metadata: { note: 'kept' },
      threadText: 'Describe item 1',
    });
    expect(provider.calls[0]!.at(-1)).toMatchObject({
      images: [{ mimeType: 'image/png', data: 'AAAA' }],
    });
    expect(session.transcriptMessages.find((m) => m.role === 'user')).toMatchObject({
      metadata: { note: 'kept' },
    });
    expect(session.messages.find((m) => m.role === 'user')?.content).toBe('Describe item 1');
  });

  test('a schema makes the answer its JSON, and a result that keeps failing ends the turn', async () => {
    const store = new SqliteCheckpointStore(':memory:');
    const schema = z.object({ outcome: z.enum(['saved', 'rejected']) });
    const good = await harness(store, [call('submit_result', { outcome: 'saved' }, 's1')], []);
    expect(
      JSON.parse(await good.harness.createSession().send('Classify', { ...noEvents, schema }))
    ).toEqual({ outcome: 'saved' });

    const bad = await harness(
      store,
      [
        call('submit_result', { outcome: 'maybe' }, 's1'),
        call('submit_result', { outcome: 'perhaps' }, 's2'),
        call('submit_result', { outcome: 'who knows' }, 's3'),
      ],
      []
    );
    await expect(
      bad.harness.createSession().send('Classify', { ...noEvents, schema, schemaRepairs: 2 })
    ).rejects.toThrow(/failed its schema 3 times/);
  });
});

/**
 * Idempotent writes: a repeat of a write answers from the store, and a write
 * a task means to make twice is still two writes.
 */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { type ChatMessage, defineTool } from '../../src/core/index.js';
import {
  InMemoryIdempotencyStore,
  callPosition,
  canonicalJson,
  idempotencyKey,
  withIdempotency,
} from '../../src/harness/index.js';
import { toolContext } from '../helpers/tools.js';

const scope = { scope: 'wf-1', runKey: 'ingest:n1', rootId: 'run-1' };

function saver(log: string[]) {
  return defineTool({
    name: 'notes_save',
    description: 'Save one note into the notes kept for this test.',
    kind: 'write',
    schema: z.object({ note: z.string(), tags: z.array(z.string()).optional() }),
    execute: ({ note }) => {
      log.push(note);
      if (note === 'explode') throw new Error('disk full');
      return { saved: note, n: log.length };
    },
  });
}

const asked = (...calls: Array<[string, unknown]>): ChatMessage[] => [
  {
    role: 'assistant',
    content: '',
    toolCalls: calls.map(([id, args]) => ({ id, name: 'notes_save', arguments: args })),
  },
];

describe('the key', () => {
  test('object key order does not change it; a different argument, run or position does', () => {
    expect(canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe('{"a":[2,{"c":2,"d":1}],"b":1}');
    const key = idempotencyKey(scope, 'notes_save', { note: 'a', tags: ['x'] }, 1);
    expect(idempotencyKey(scope, 'notes_save', { tags: ['x'], note: 'a' }, 1)).toBe(key);
    expect(idempotencyKey(scope, 'notes_save', { note: 'b', tags: ['x'] }, 1)).not.toBe(key);
    expect(idempotencyKey(scope, 'notes_save', { note: 'a', tags: ['x'] }, 2)).not.toBe(key);
    expect(
      idempotencyKey({ ...scope, runKey: 'ingest:n2' }, 'notes_save', { note: 'a', tags: ['x'] }, 1)
    ).not.toBe(key);
  });

  test("a call's position is counted among identical calls only", () => {
    const messages = asked(['c1', { note: 'a' }], ['c2', { note: 'b' }], ['c3', { note: 'a' }]);
    expect(callPosition(messages, 'c1', 'notes_save', { note: 'a' })).toBe(1);
    expect(callPosition(messages, 'c3', 'notes_save', { note: 'a' })).toBe(2);
    expect(callPosition(messages, 'c2', 'notes_save', { note: 'b' })).toBe(1);
    expect(callPosition([], undefined, 'notes_save', { note: 'a' })).toBe(1);
  });
});

describe('a keyed write', () => {
  test('a repeat from a second attempt answers with what the first returned, and commits', async () => {
    const log: string[] = [];
    const store = new InMemoryIdempotencyStore();
    const tool = withIdempotency(saver(log), store, scope);
    const first = await tool.execute(
      { note: 'a' },
      toolContext({ toolCallId: 'c1', messages: asked(['c1', { note: 'a' }]) })
    );

    // A fresh session asks for the same save, under a new call id.
    let committed = false;
    const again = await tool.execute(
      { note: 'a' },
      toolContext({
        toolCallId: 'x9',
        messages: asked(['x9', { note: 'a' }]),
        commit: () => {
          committed = true;
        },
      })
    );
    expect(again).toEqual(first);
    expect(log).toEqual(['a']);
    expect(committed).toBe(true);
  });

  test('the same save twice in one conversation is made twice', async () => {
    const log: string[] = [];
    const tool = withIdempotency(saver(log), new InMemoryIdempotencyStore(), scope);
    const messages = asked(['c1', { note: 'a' }], ['c2', { note: 'a' }]);
    await tool.execute({ note: 'a' }, toolContext({ toolCallId: 'c1', messages }));
    await tool.execute({ note: 'a' }, toolContext({ toolCallId: 'c2', messages }));
    expect(log).toEqual(['a', 'a']);
  });

  test('the same save in two turns is made twice, when the server numbers its call ids per turn', async () => {
    // A server that sends no ids gets `call_<index>` (providers.ts): the same each turn.
    const log: string[] = [];
    const tool = withIdempotency(saver(log), new InMemoryIdempotencyStore(), scope);
    const first = asked(['call_0', { note: 'a' }]);
    await tool.execute({ note: 'a' }, toolContext({ toolCallId: 'call_0', messages: first }));
    const second = [
      ...first,
      { role: 'tool' as const, toolCallId: 'call_0', content: '{}' },
      ...asked(['call_0', { note: 'a' }]),
    ];
    expect(callPosition(second, 'call_0', 'notes_save', { note: 'a' })).toBe(2);
    await tool.execute({ note: 'a' }, toolContext({ toolCallId: 'call_0', messages: second }));
    expect(log).toEqual(['a', 'a']);
  });

  test('a call that threw kept nothing, so it is made again', async () => {
    const log: string[] = [];
    const tool = withIdempotency(saver(log), new InMemoryIdempotencyStore(), scope);
    const context = toolContext({ toolCallId: 'c1', messages: asked(['c1', { note: 'explode' }]) });
    await expect(tool.execute({ note: 'explode' }, context)).rejects.toThrow('disk full');
    await expect(tool.execute({ note: 'explode' }, context)).rejects.toThrow('disk full');
    expect(log).toEqual(['explode', 'explode']);
  });

  test('a read is left exactly as it is', () => {
    const read = defineTool({
      name: 'notes_read',
      description: 'Read the notes that are kept for this test.',
      kind: 'read',
      schema: z.object({}),
      execute: () => 'notes',
    });
    expect(withIdempotency(read, new InMemoryIdempotencyStore(), scope)).toBe(read);
  });
});

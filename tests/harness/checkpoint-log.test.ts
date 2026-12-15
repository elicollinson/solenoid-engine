/**
 * Append-log checkpoints.
 *
 * What these guard: a checkpoint is stored as a change, not a copy; a session
 * loads back exactly what was saved, whatever shape the change took; storage
 * grows with the conversation rather than with its square; and a file written
 * as snapshots still opens.
 */
import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Message } from '@ag-ui/core';
import type { ChatMessage } from '../../src/core/index.js';
import {
  CheckpointFolds,
  type SaveCheckpointInput,
  SqliteCheckpointStore,
  applyListDelta,
  asListDelta,
  diffList,
  foldBackwards,
  foldRecords,
} from '../../src/harness/index.js';

const DEVICE = { id: 'dev', name: 'test' };
const dirs: string[] = [];
const stores: SqliteCheckpointStore[] = [];

afterEach(async () => {
  while (stores.length) await stores.pop()!.close();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'solenoid-cp-log-'));
  dirs.push(dir);
  return join(dir, 'checkpoints.db');
}

function open(path = ':memory:'): SqliteCheckpointStore {
  const store = new SqliteCheckpointStore(path);
  stores.push(store);
  return store;
}

const user = (content: string): ChatMessage => ({ role: 'user', content });
const assistant = (content: string): ChatMessage => ({ role: 'assistant', content });
const threadMessage = (id: string, content: string): Message =>
  ({ id, role: 'assistant', content }) as Message;

const save = (
  store: SqliteCheckpointStore,
  transcript: ChatMessage[],
  thread: Message[] = [],
  rest: Partial<SaveCheckpointInput> = {}
) =>
  store.save({
    sessionId: 's1',
    status: 'running',
    kind: 'step_tools',
    device: DEVICE,
    transcript,
    thread,
    ...rest,
  });

/** The stored deltas of a session, as written. */
function stored(path: string, sessionId = 's1') {
  const db = new Database(path, { readonly: true });
  try {
    return db
      .query<{ seq: number; transcript: string; thread: string }, [string]>(
        'SELECT seq, transcript, thread FROM checkpoints WHERE session_id = ?1 ORDER BY seq'
      )
      .all(sessionId)
      .map((row) => ({
        seq: row.seq,
        transcript: JSON.parse(row.transcript),
        thread: JSON.parse(row.thread),
      }));
  } finally {
    db.close();
  }
}

describe('a list delta', () => {
  test('a normal step keeps everything and adds the new', () => {
    const before = diffList([], [user('a')]).folded;
    expect(diffList(before, [user('a'), assistant('b')]).delta).toEqual({
      keep: 1,
      add: [assistant('b')],
    });
  });

  test('a rewritten last message keeps one less', () => {
    const before = diffList([], [user('a'), assistant('par')]).folded;
    expect(diffList(before, [user('a'), assistant('partial, now whole')]).delta).toEqual({
      keep: 1,
      add: [assistant('partial, now whole')],
    });
  });

  test('a rollback keeps the length at turn start and adds nothing', () => {
    const before = diffList([], [user('a'), assistant('b'), user('c'), assistant('d')]).folded;
    expect(diffList(before, [user('a'), assistant('b'), user('c')]).delta).toEqual({
      keep: 3,
      add: [],
    });
  });

  test('applying a delta gives back what was diffed, and a gap is an error', () => {
    const next = [user('a'), assistant('b')];
    const { delta, folded } = diffList(diffList([], [user('a')]).folded, next);
    expect(applyListDelta(diffList([], [user('a')]).folded, delta)).toEqual(folded);
    expect(() => applyListDelta([], { keep: 2, add: [] })).toThrow(/missing a record/);
  });

  test('a stored array is a snapshot from before the log', () => {
    expect(asListDelta([user('a')])).toEqual({ keep: 0, add: [user('a')] });
    expect(() => asListDelta('nope')).toThrow();
    const folded = foldRecords([
      { transcript: [user('old'), assistant('snapshot')], thread: [] },
      { transcript: { keep: 2, add: [user('new')] }, thread: { keep: 0, add: [] } },
    ]);
    expect(folded.transcript.map((m) => JSON.parse(m).content)).toEqual(['old', 'snapshot', 'new']);
  });
});

describe('reading a list from its end', () => {
  const records = [
    { keep: 0, add: [user('a')] },
    { keep: 1, add: [assistant('b'), assistant('half')] },
    { keep: 2, add: [assistant('whole'), user('c')] },
    { keep: 3, add: [] },
    { keep: 3, add: [assistant('d')] },
  ];

  test('yields the same elements as a full fold, last first', () => {
    const forwards = foldRecords(
      records.map((r) => ({ transcript: r, thread: { keep: 0, add: [] } }))
    );
    const backwards = [...foldBackwards<ChatMessage>([...records].reverse())];
    expect(backwards.map((m) => JSON.stringify(m))).toEqual([...forwards.transcript].reverse());
    expect(backwards.map((m) => m.content)).toEqual(['d', 'whole', 'b', 'a']);
  });

  // The property verification/dafny/models/foldBackwards.dfy proves of a hand
  // transcription of foldBackwards, checked here against the real generator.
  test('yields a full fold reversed, for any log of saves', () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed % n;
    };
    for (let run = 0; run < 300; run++) {
      const log: { keep: number; add: ChatMessage[] }[] = [];
      let list: ChatMessage[] = [];
      for (let step = random(12); step >= 0; step--) {
        // An append, a rewrite of the last message, or a rollback, as saves make them.
        const keep = random(list.length + 1);
        const next = [...list.slice(0, keep)];
        for (let i = random(4); i > 0; i--) next.push(user(`m${run}.${step}.${i}`));
        const { delta } = diffList(
          list.map((m) => JSON.stringify(m)),
          next
        );
        log.push(delta as { keep: number; add: ChatMessage[] });
        list = next;
      }
      const forwards = foldRecords(
        log.map((r) => ({ transcript: r, thread: { keep: 0, add: [] } }))
      );
      const backwards = [...foldBackwards<ChatMessage>([...log].reverse())];
      expect(backwards.map((m) => JSON.stringify(m))).toEqual([...forwards.transcript].reverse());
    }
  });

  test('reads no further back than it is asked to', () => {
    let read = 0;
    function* newestFirst() {
      for (const record of [...records].reverse()) {
        read++;
        yield record;
      }
    }
    const [last] = foldBackwards<ChatMessage>(newestFirst());
    expect(last!.content).toBe('d');
    expect(read).toBe(1);
  });

  test('a snapshot from before the log ends the read', () => {
    const mixed = [
      { keep: 2, add: [user('new')] },
      [user('old'), assistant('snapshot')],
      [user('older')],
    ];
    expect([...foldBackwards<ChatMessage>(mixed)].map((m) => m.content)).toEqual([
      'new',
      'snapshot',
      'old',
    ]);
  });
});

describe('the fold cache', () => {
  test('reads the records only when memory is not at the stored seq', () => {
    const folds = new CheckpointFolds();
    let reads = 0;
    const records: Array<{ transcript: unknown; thread: unknown }> = [];
    const read = () => {
      reads++;
      return records;
    };
    records.push(folds.delta('s', 0, { transcript: [user('a')], thread: [] }, read));
    records.push(
      folds.delta('s', 1, { transcript: [user('a'), assistant('b')], thread: [] }, read)
    );
    expect(reads).toBe(0);
    // Another writer saved seq 3: memory stands at 2, so the rows are read.
    records.push({ transcript: { keep: 2, add: [user('c')] }, thread: { keep: 0, add: [] } });
    const delta = folds.delta(
      's',
      3,
      { transcript: [user('a'), assistant('b'), user('c'), assistant('d')], thread: [] },
      read
    );
    expect(reads).toBe(1);
    expect(delta.transcript).toEqual({ keep: 3, add: [assistant('d')] });
  });
});

describe('the SQLite store', () => {
  test('stores each step as a change and loads back the whole', async () => {
    const path = tempPath();
    const store = open(path);
    const thread = [threadMessage('m1', 'hel')];
    await save(store, [user('q')], thread, { kind: 'turn_start' });
    await save(store, [user('q'), assistant('calls')], [threadMessage('m1', 'hello')]);
    await save(
      store,
      [user('q'), assistant('calls'), assistant('done')],
      [threadMessage('m1', 'hello'), threadMessage('m2', 'x')],
      {
        kind: 'turn_end',
        status: 'idle',
      }
    );

    const rows = stored(path);
    expect(rows.map((r) => r.transcript)).toEqual([
      { keep: 0, add: [user('q')] },
      { keep: 1, add: [assistant('calls')] },
      { keep: 2, add: [assistant('done')] },
    ]);
    // The streamed message grew, so it is the one element rewritten.
    expect(rows[1]!.thread).toEqual({ keep: 0, add: [threadMessage('m1', 'hello')] });
    expect(rows[2]!.thread).toEqual({ keep: 1, add: [threadMessage('m2', 'x')] });

    const loaded = await store.load('s1');
    expect(loaded?.checkpoint.seq).toBe(3);
    expect(loaded?.checkpoint.kind).toBe('turn_end');
    expect(loaded?.checkpoint.transcript).toEqual([
      user('q'),
      assistant('calls'),
      assistant('done'),
    ]);
    expect(loaded?.checkpoint.thread).toEqual([
      threadMessage('m1', 'hello'),
      threadMessage('m2', 'x'),
    ]);
  });

  test('a rollback to turn start loads as the shorter transcript', async () => {
    const store = open();
    await save(store, [user('one'), assistant('answer')], [], { kind: 'turn_end', status: 'idle' });
    await save(store, [user('one'), assistant('answer'), user('two')], [], { kind: 'turn_start' });
    await save(store, [user('one'), assistant('answer'), user('two'), assistant('half')]);
    await save(store, [user('one'), assistant('answer'), user('two')], [], {
      kind: 'turn_end',
      status: 'failed',
    });
    expect((await store.load('s1'))?.checkpoint.transcript).toEqual([
      user('one'),
      assistant('answer'),
      user('two'),
    ]);
  });

  test('a second connection sees and extends what the first saved', async () => {
    const path = tempPath();
    const first = open(path);
    await save(first, [user('a')]);
    await save(first, [user('a'), assistant('b')]);
    const second = open(path);
    await save(second, [user('a'), assistant('b'), user('c')]);
    // The first connection's memory is one save behind; it must notice.
    await save(first, [user('a'), assistant('b'), user('c'), assistant('d')]);
    expect(stored(path).at(-1)!.transcript).toEqual({ keep: 3, add: [assistant('d')] });
    expect((await second.load('s1'))?.checkpoint.transcript).toHaveLength(4);
  });

  test("fifty steps' storage grows with the conversation, not its square", async () => {
    const store = open();
    const transcript: ChatMessage[] = [user('start')];
    const sizes: number[] = [];
    for (let step = 0; step < 50; step++) {
      transcript.push(assistant(`step ${step} ${'x'.repeat(500)}`));
      await save(store, [...transcript]);
      sizes.push(store.storedBytes('s1'));
    }
    const perStep = sizes[49]! / 50;
    // A snapshot store would hold about 25 times this by step 50.
    expect(perStep).toBeLessThan(700);
    expect(sizes[49]! - sizes[48]!).toBeLessThan(700);
    expect((await store.load('s1'))?.checkpoint.transcript).toHaveLength(51);
  });

  test('a file written as snapshots opens: only its newest row per session is kept, as the base', async () => {
    const path = tempPath();
    const legacy = new Database(path, { create: true });
    legacy.run(`CREATE TABLE sessions (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT NOT NULL, status TEXT NOT NULL,
      origin_device_id TEXT NOT NULL, origin_device_name TEXT NOT NULL, last_device_id TEXT NOT NULL,
      last_device_name TEXT NOT NULL, last_seq INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
    legacy.run(`CREATE TABLE checkpoints (session_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
      device_id TEXT NOT NULL, device_name TEXT NOT NULL, committed INTEGER NOT NULL DEFAULT 0, turn_start_seq INTEGER NOT NULL,
      transcript TEXT NOT NULL, thread TEXT NOT NULL, pending TEXT, created_at TEXT NOT NULL, PRIMARY KEY (session_id, seq))`);
    legacy.run(
      `INSERT INTO sessions VALUES ('s1', NULL, 'old', 'idle', 'd', 'd', 'd', 'd', 2, '2026-01-01', '2026-01-01')`
    );
    const insert = legacy.query(
      `INSERT INTO checkpoints VALUES ('s1', ?1, 'turn_end', 'd', 'd', 0, 1, ?2, '[]', NULL, '2026-01-01')`
    );
    insert.run(1, JSON.stringify([user('a')]));
    insert.run(2, JSON.stringify([user('a'), assistant('b')]));
    legacy.close();

    const store = open(path);
    expect(stored(path).map((r) => r.seq)).toEqual([2]);
    expect((await store.load('s1'))?.checkpoint.transcript).toEqual([user('a'), assistant('b')]);
    await save(store, [user('a'), assistant('b'), user('c')]);
    expect(stored(path).at(-1)!.transcript).toEqual({ keep: 2, add: [user('c')] });
    expect((await store.load('s1'))?.checkpoint.transcript).toHaveLength(3);
  });

  test('deleting a session forgets it, so its id can be used again from nothing', async () => {
    const store = open();
    await save(store, [user('a'), assistant('b')]);
    await store.delete('s1');
    await save(store, [user('fresh')]);
    expect((await store.load('s1'))?.checkpoint.transcript).toEqual([user('fresh')]);
  });
});

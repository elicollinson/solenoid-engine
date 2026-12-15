/**
 * The subagent queue, end to end over in-memory stores and a scripted model.
 *
 * What these guard: a parent fans out, sleeps and is woken with a summary; the
 * slots hold; a write is governed by what the skill declared and the person
 * granted, and a missing answer pauses rather than declines; every way a run
 * can be cut short leaves it somewhere it can be carried on from; and a
 * repeated write is not made twice.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { type ChatMessage, ProviderStalledError } from '../../src/core/index.js';
import {
  FAILED_ERROR_CHARS,
  FAILED_RUNS_NAMED,
  type HeadlessRun,
  InMemoryListStore,
  RunStateError,
  isProviderOutage,
  reportBatches,
  wakeMessage,
} from '../../src/harness/index.js';
import {
  type World,
  childHandler,
  gate,
  parentHandler,
  settle,
  world,
} from '../helpers/headless.js';
import { call, say } from '../helpers/scripted-provider.js';

let w: World;
afterEach(async () => {
  await w?.close();
});

const states = (runs: Array<{ key: string; state: string }>) =>
  Object.fromEntries(runs.map((run) => [run.key, run.state]));

/** A model server failure, told apart by the test's own rule so the agent's retries do not slow it. */
const serverDown = () => new Error('model server down');
const isServerDown = (error: unknown) =>
  error instanceof Error && error.message === 'model server down';

describe('a parent fans work out', () => {
  test('queues one child per item, sleeps, and is woken with a summary once they finish', async () => {
    w = await world();
    const run = await w.run();

    expect(run.state).toBe('done');
    expect(run.output).toBe('All done.');
    expect(states(w.children(run.id))).toEqual({ n1: 'done', n2: 'done', n3: 'done' });
    expect(w.saved.sort()).toEqual(['n1', 'n2', 'n3']);
    expect(w.children(run.id).map((c) => c.output)).toEqual([
      { outcome: 'saved' },
      { outcome: 'saved' },
      { outcome: 'saved' },
    ]);

    // The parent slept between its two turns and was told what came back.
    const parentStates = w.changes.filter((c) => c.role === 'parent').map((c) => c.to);
    expect(parentStates).toEqual(['queued', 'running', 'sleeping', 'queued', 'running', 'done']);
    const woken = w.provider.calls
      .filter((c) => c.skill === 'sweep')
      .at(-1)!
      .messages.at(-1)!;
    expect(woken.content).toContain('Your subagents have finished');
    expect(woken.content).toContain('· ingest\n  done 3');
    expect(woken.content).toContain('tally: outcome → saved 3');
    expect(woken.content).toMatch(/results: \{"kind":"list","id":"list-\d+","count":3\}/);
  });

  test('a child reads the content its reference names, and the parent never does', async () => {
    w = await world();
    await w.run();
    const child = w.provider.calls.find((c) => c.skill === 'ingest')!;
    expect(child.messages.find((m) => m.role === 'user')!.content).toMatch(
      /## Item 1: note:n\d\n\w+ note/
    );
    for (const parent of w.provider.calls.filter((c) => c.skill === 'sweep')) {
      expect(JSON.stringify(parent.messages)).not.toContain('first note');
    }
  });

  test('a finished child keeps no checkpoints; the parent keeps its own', async () => {
    w = await world();
    const run = await w.run();
    for (const child of w.children(run.id)) {
      expect(await w.checkpoints.load(child.sessionId!)).toBeUndefined();
    }
    expect((await w.checkpoints.load(run.id))?.session.status).toBe('idle');
  });

  test('a turn that ends with nothing queued finishes the run', async () => {
    w = await world();
    w.provider.handlers.set('sweep', () => say('Nothing to do.'));
    const run = await w.run();
    expect(run.state).toBe('done');
    expect(w.children(run.id)).toEqual([]);
  });

  test("children that all finish before the parent's turn ends are still reported", async () => {
    w = await world({ notes: { n1: 'only note' } });
    const hold = gate();
    w.provider.handlers.set('sweep', async (turn) => {
      // Held on the turn after queueing, until the child has finished.
      if (turn.step === 2) await hold.promise;
      return parentHandler(turn);
    });
    const started = await w.queue.start({ scope: 'wf-1', skill: 'sweep' });
    while (w.children(started.id)[0]?.state !== 'done') await settle();
    hold.resolve();
    await w.queue.idle();
    const run = w.store.get(started.id)!;
    expect(run.state).toBe('done');
    expect(run.output).toBe('All done.');
  });

  test("a reducer is queued over the results list and reads the children's answers", async () => {
    w = await world();
    let reduced = false;
    w.provider.handlers.set('sweep', (turn) => {
      if (turn.said.startsWith('Your subagents have finished') && !reduced) {
        reduced = true;
        const results = JSON.parse(/results: (\{.*\})/.exec(turn.said)![1]!);
        return turn.step === 3
          ? call('subagents_queue', { skill: 'reduce', items: results, group: 10 }, 'reduce')
          : say('unexpected');
      }
      if (turn.step === 4) return say('Reducing.');
      return parentHandler(turn);
    });
    const run = await w.run();
    expect(run.state).toBe('done');
    const reducer = w.children(run.id).find((c) => c.skill === 'reduce')!;
    expect(reducer.items).toHaveLength(3);
    expect(reducer.output).toBe('A line that sums them up.');
    const read = w.provider.calls
      .find((c) => c.skill === 'reduce')!
      .messages.find((m) => m.role === 'user')!;
    expect(read.content).toContain('{"outcome":"saved"}');
    expect(read.content).toContain('## Item 3: subagent_output:');
  });
});

describe('slots', () => {
  test("at most two children are in flight, and a parent's turn does not wait behind them", async () => {
    w = await world({ notes: { n1: 'a', n2: 'b', n3: 'c', n4: 'd' } });
    const release = gate();
    let inFlight = 0;
    let peak = 0;
    w.provider.handlers.set('ingest', async (turn) => {
      if (turn.step === 0) {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await release.promise;
        inFlight--;
      }
      return childHandler(turn);
    });
    const first = await w.queue.start({ scope: 'wf-1', skill: 'sweep' });
    while (w.children(first.id).filter((c) => c.state === 'running').length < 2) await settle();
    await settle();
    expect(w.children(first.id).filter((c) => c.state === 'queued')).toHaveLength(2);

    // Both child slots are full; a second run's parent still gets its turn.
    const second = await w.queue.start({ scope: 'wf-2', skill: 'sweep' });
    while (w.store.get(second.id)!.state !== 'sleeping') await settle();

    release.resolve();
    await w.queue.idle();
    expect(peak).toBe(2);
    expect(w.store.get(first.id)!.state).toBe('done');
    expect(w.store.get(second.id)!.state).toBe('done');
  });

  test('nothing is claimed while the queue is held', async () => {
    let held = true;
    w = await world({ held: () => held });
    const started = await w.queue.start({ scope: 'wf-1', skill: 'sweep' });
    await w.queue.idle();
    expect(w.store.get(started.id)!.state).toBe('queued');
    held = false;
    await w.queue.idle();
    expect(w.store.get(started.id)!.state).toBe('done');
  });
});

describe('permission at run time', () => {
  test('a declared write with no answer pauses the child at its checkpoint and frees its slot', async () => {
    w = await world();
    w.grants.delete('notes.write');
    const run = await w.run();

    expect(run.state).toBe('sleeping');
    const children = w.children(run.id);
    expect(states(children)).toEqual({ n1: 'paused', n2: 'paused', n3: 'paused' });
    expect(children[0]!.pause).toMatchObject({ capability: 'notes.write', tool: 'notes_save' });
    expect(w.saved).toEqual([]);
    expect((await w.checkpoints.load(children[0]!.sessionId!))?.checkpoint.kind).toBe('interrupt');
  });

  test('allowing resumes every child paused on that capability, and each write is made once', async () => {
    w = await world();
    w.grants.delete('notes.write');
    const run = await w.run();
    expect(await w.queue.answer(run.id, 'notes.write', true)).toBe(3);
    await w.queue.idle();
    expect(states(w.children(run.id))).toEqual({ n1: 'done', n2: 'done', n3: 'done' });
    expect(w.saved.sort()).toEqual(['n1', 'n2', 'n3']);
    expect(w.store.get(run.id)!.state).toBe('done');
    // Resumed from the checkpoint: the model was not asked to make the call again.
    expect(w.provider.calls.filter((c) => c.skill === 'ingest')).toHaveLength(6);
  });

  test('denying fails them as not approved, and the parent hears of it', async () => {
    w = await world();
    w.grants.delete('notes.write');
    const run = await w.run();
    await w.queue.answer(run.id, 'notes.write', false);
    await w.queue.idle();
    const children = w.children(run.id);
    expect(states(children)).toEqual({ n1: 'failed', n2: 'failed', n3: 'failed' });
    expect(children[0]!.error).toBe('not approved');
    expect(children[0]!.attempts).toBe(0);
    expect(w.saved).toEqual([]);
    const woken = w.provider.calls
      .filter((c) => c.skill === 'sweep')
      .at(-1)!
      .messages.at(-1)!;
    expect(woken.content).toContain('failed 3');
    expect(woken.content).toMatch(/failed: \{"kind":"list","id":"list-\d+","count":3\}/);
    expect(woken.content).toContain(
      '  failed runs:\n    n1 → not approved\n    n2 → not approved\n    n3 → not approved'
    );
    expect(w.store.get(run.id)!.state).toBe('done');
  });

  test('a pause nobody answers within the hour fails', async () => {
    w = await world();
    w.grants.delete('notes.write');
    const run = await w.run();
    w.clock.now += 59 * 60_000;
    await w.queue.idle();
    expect(w.children(run.id).every((c) => c.state === 'paused')).toBe(true);
    w.clock.now += 2 * 60_000;
    await w.queue.idle();
    const children = w.children(run.id);
    expect(children.every((c) => c.state === 'failed')).toBe(true);
    expect(children[0]!.error).toContain('nobody answered within 60 minutes');
    expect(w.store.get(run.id)!.state).toBe('done');
  });

  test('a standing deny refuses the write and the child carries on', async () => {
    w = await world();
    w.grants.set('notes.write', 'deny');
    w.provider.handlers.set('ingest', (turn) =>
      turn.step === 0
        ? call('notes_save', { note: turn.items[0] }, 'save')
        : call('submit_result', { outcome: 'rejected' }, 'submit')
    );
    const run = await w.run();
    expect(w.saved).toEqual([]);
    expect(w.children(run.id).map((c) => c.output)).toEqual(Array(3).fill({ outcome: 'rejected' }));
    const told = w.provider.calls
      .filter((c) => c.skill === 'ingest')
      .at(-1)!
      .messages.at(-1)!;
    expect(told.content).toContain('is denied for this run');
  });

  test('a write the skill did not declare is refused even where it is granted', async () => {
    w = await world({ notes: { n1: 'a' } });
    w.grants.set('calendar.write', 'allow');
    w.provider.handlers.set('ingest', (turn) =>
      turn.step === 0
        ? call('calendar_create', {}, 'cal')
        : call('submit_result', { outcome: 'rejected' }, 'submit')
    );
    const run = await w.run();
    expect(w.children(run.id)[0]!.state).toBe('done');
    const told = w.provider.calls
      .filter((c) => c.skill === 'ingest')
      .at(-1)!
      .messages.at(-1)!;
    expect(told.content).toContain('does not declare "calendar.write"');
  });

  test('an answer and a cancel arriving together cannot both win', async () => {
    w = await world({ notes: { n1: 'a' } });
    w.grants.delete('notes.write');
    const run = await w.run();
    const [answered, cancelled] = await Promise.all([
      w.queue.answer(run.id, 'notes.write', true),
      w.queue.cancel(run.id),
    ]);
    await w.queue.idle();
    const child = w.children(run.id)[0]!;
    // Whichever was first, the run ends cancelled and the write is never made.
    expect(answered + cancelled).toBeGreaterThan(0);
    expect(child.state).toBe('cancelled');
    expect(w.store.get(run.id)!.state).toBe('cancelled');
    expect(w.saved).toEqual([]);
  });
});

describe('failures and what they count', () => {
  test('a task failure counts an attempt, and the parent can retry the failed list', async () => {
    w = await world({ notes: { n1: 'a', n2: 'b' } });
    let failures = 0;
    w.provider.handlers.set('ingest', (turn) => {
      if (turn.items[0] === 'n2' && failures < 1) {
        failures++;
        throw new Error('the model answered nonsense');
      }
      return childHandler(turn);
    });
    let retried = false;
    w.provider.handlers.set('sweep', (turn) => {
      if (turn.said.startsWith('Your subagents have finished') && !retried) {
        const failed = /failed: (\{.*\})/.exec(turn.said);
        if (failed) {
          retried = true;
          return call(
            'subagents_queue',
            { skill: 'ingest', items: JSON.parse(failed[1]!) },
            'retry'
          );
        }
      }
      if (retried && turn.messages.at(-1)!.role === 'tool' && turn.step > 3)
        return say('Retrying.');
      return parentHandler(turn);
    });
    const run = await w.run();
    expect(run.state).toBe('done');
    const n2 = w.children(run.id).filter((c) => c.key === 'n2');
    expect(n2.map((c) => [c.state, c.attempts])).toEqual([
      ['failed', 1],
      ['done', 1],
    ]);
    expect(w.saved.sort()).toEqual(['n1', 'n2']);
  });

  test('after three failures an item is dead, and a later run skips it until the skill changes', async () => {
    w = await world({ notes: { n1: 'a' } });
    w.provider.handlers.set('ingest', () => {
      throw new Error('always wrong');
    });
    for (const expected of ['failed', 'failed', 'dead'] as const) {
      const run = await w.run();
      expect(w.children(run.id)[0]!.state).toBe(expected);
    }
    const skipped = await w.run();
    expect(w.children(skipped.id)).toEqual([]);
    const result = w.provider.calls
      .filter((c) => c.skill === 'sweep')
      .at(-1)!
      .messages.at(-1)!;
    expect(result.content).toContain('failed 3 times; skipped until ingest is changed');

    w.skills.set('ingest', { ...w.skills.get('ingest')!, revision: 2 });
    w.provider.handlers.set('ingest', childHandler);
    const fresh = await w.run();
    expect(w.children(fresh.id)[0]).toMatchObject({ state: 'done', attempts: 0 });
  });

  test('a model server failure puts the child back without counting, and the queue backs off', async () => {
    let up = false;
    w = await world({
      notes: { n1: 'a' },
      probe: async () => up,
      backoff: { firstMs: 1_000, maxMs: 8_000 },
      isProviderOutage: isServerDown,
    });
    w.provider.handlers.set('ingest', (turn) => {
      if (!up) throw serverDown();
      return childHandler(turn);
    });
    const started = await w.queue.start({ scope: 'wf-1', skill: 'sweep' });
    await w.queue.idle();
    const child = w.children(started.id)[0]!;
    expect(child).toMatchObject({ state: 'queued', attempts: 0 });

    // Inside the backoff nothing is claimed, even with the server back.
    up = true;
    await w.queue.idle();
    expect(w.children(started.id)[0]!.state).toBe('queued');

    w.clock.now += 1_000;
    await w.queue.idle();
    expect(w.children(started.id)[0]).toMatchObject({ state: 'done', attempts: 0 });
    expect(w.store.get(started.id)!.state).toBe('done');
  });

  test('the backoff doubles while the probe keeps failing', async () => {
    w = await world({
      notes: { n1: 'a' },
      probe: async () => false,
      backoff: { firstMs: 1_000, maxMs: 8_000 },
      isProviderOutage: isServerDown,
    });
    w.provider.handlers.set('ingest', () => {
      throw serverDown();
    });
    const started = await w.queue.start({ scope: 'wf-1', skill: 'sweep' });
    await w.queue.idle();
    const calls = () => w.provider.calls.filter((c) => c.skill === 'ingest').length;
    const before = calls();
    for (const wait of [1_000, 2_000, 4_000]) {
      w.clock.now += wait - 1;
      await w.queue.idle();
      w.clock.now += 1;
      await w.queue.idle();
    }
    // The probe never passed, so the child was never tried again.
    expect(calls()).toBe(before);
    expect(w.children(started.id)[0]!.state).toBe('queued');
  });

  test('an answer that keeps failing its schema fails the child after two repairs', async () => {
    w = await world({ notes: { n1: 'a' } });
    w.provider.handlers.set('ingest', (turn) =>
      call('submit_result', { outcome: 'who knows' }, `s${turn.step}`)
    );
    const run = await w.run();
    const child = w.children(run.id)[0]!;
    expect(child.state).toBe('failed');
    expect(child.error).toContain('failed its schema 3 times');
    expect(w.provider.calls.filter((c) => c.skill === 'ingest')).toHaveLength(3);
  });

  test('a reference that names nothing is rejected when queued, with the reason', async () => {
    w = await world();
    w.provider.handlers.set('sweep', (turn) => {
      if (turn.step === 1) w.notes.delete('n2');
      return parentHandler(turn);
    });
    const run = await w.run();
    expect(Object.keys(states(w.children(run.id)))).toEqual(['n1', 'n3']);
    const answer = w.provider.calls.filter((c) => c.skill === 'sweep')[2]!.messages.at(-1)!;
    expect(JSON.parse(answer.content)).toMatchObject({
      queued: 2,
      rejected: [{ key: 'n2', reason: 'note:n2 no longer exists' }],
    });
  });

  test('content that goes missing before a child starts fails it before the model is asked', async () => {
    let held = false;
    w = await world({ notes: { n1: 'a' }, held: () => held });
    w.provider.handlers.set('sweep', (turn) => {
      // Children wait from the moment they are queued, so the test can act before one starts.
      if (turn.step === 1) held = true;
      return parentHandler(turn);
    });
    const started = await w.run();
    w.notes.delete('n1');
    held = false;
    await w.queue.idle();
    const run = w.store.get(started.id)!;
    const child = w.children(run.id)[0]!;
    expect(child).toMatchObject({ state: 'failed', error: 'note:n1 no longer exists' });
    expect(w.provider.calls.filter((c) => c.skill === 'ingest')).toEqual([]);
  });
});

describe('telling a model server failure from a task failure', () => {
  test("a 5xx, a dropped connection and a stall are the server's; anything else is the task's", () => {
    expect(isProviderOutage(Object.assign(new Error('503'), { status: 503 }))).toBe(true);
    expect(isProviderOutage(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }))).toBe(
      true
    );
    expect(isProviderOutage(new ProviderStalledError('first_byte', 60_000))).toBe(true);
    expect(
      isProviderOutage(
        new Error('wrapped', { cause: Object.assign(new Error('502'), { status: 502 }) })
      )
    ).toBe(true);
    expect(isProviderOutage(new Error('the model answered nonsense'))).toBe(false);
    expect(isProviderOutage(Object.assign(new Error('bad request'), { status: 400 }))).toBe(false);
  });

  test('without a probe, one run finds out whether the server is back', async () => {
    let up = false;
    w = await world({ backoff: { firstMs: 1_000, maxMs: 8_000 }, isProviderOutage: isServerDown });
    w.provider.handlers.set('ingest', (turn) => {
      if (!up) throw serverDown();
      return childHandler(turn);
    });
    const started = await w.queue.start({ scope: 'wf-1', skill: 'sweep' });
    await w.queue.idle();
    expect(w.children(started.id).every((c) => c.state === 'queued' && c.attempts === 0)).toBe(
      true
    );
    const before = w.provider.calls.filter((c) => c.skill === 'ingest').length;

    // Still down: exactly one child is tried, and the wait lengthens.
    w.clock.now += 60_000;
    await w.queue.idle();
    expect(w.provider.calls.filter((c) => c.skill === 'ingest').length).toBe(before + 1);

    up = true;
    w.clock.now += 60_000;
    await w.queue.idle();
    expect(w.children(started.id).every((c) => c.state === 'done')).toBe(true);
    expect(w.store.get(started.id)!.state).toBe('done');
  });
});

describe('a skill changed or switched off mid-batch', () => {
  test('queued children of an edited skill fail as "skill changed", without an attempt', async () => {
    let held = false;
    w = await world({ held: () => held });
    w.provider.handlers.set('sweep', (turn) => {
      if (turn.step === 1) held = true;
      return parentHandler(turn);
    });
    const run = await w.run();
    w.skills.set('ingest', { ...w.skills.get('ingest')!, revision: 2 });
    held = false;
    await w.queue.idle();
    const children = w.children(run.id);
    expect(children.every((c) => c.state === 'failed' && c.error === 'skill changed')).toBe(true);
    expect(children.every((c) => c.attempts === 0)).toBe(true);
    expect(w.saved).toEqual([]);
  });

  test('the host can refuse a skill at queue time, and the parent is told why', async () => {
    w = await world({
      mayQueue: (_parent, skill) =>
        skill.revision === 1 ? undefined : `${skill.name} has changed since it was approved`,
    });
    w.skills.set('ingest', { ...w.skills.get('ingest')!, revision: 2 });
    const run = await w.run();
    expect(w.children(run.id)).toEqual([]);
    const told = w.provider.calls
      .filter((c) => c.skill === 'sweep')
      .at(-1)!
      .messages.at(-1)!;
    expect(told.content).toContain('ingest has changed since it was approved');
    expect(run.state).toBe('done');
  });

  test('queued children of a skill switched off are cancelled with the reason', async () => {
    let held = false;
    w = await world({ held: () => held });
    w.provider.handlers.set('sweep', (turn) => {
      if (turn.step === 1) held = true;
      return parentHandler(turn);
    });
    const run = await w.run();
    w.skills.set('ingest', { ...w.skills.get('ingest')!, enabled: false });
    held = false;
    await w.queue.idle();
    const children = w.children(run.id);
    expect(children.every((c) => c.state === 'cancelled')).toBe(true);
    expect(children[0]!.error).toContain('switched off');
    expect(w.store.get(run.id)!.state).toBe('done');
  });
});

describe('a run that stops', () => {
  test('a parent out of steps stops the run; Continue gives it a fresh budget', async () => {
    w = await world({ notes: { n1: 'a' } });
    w.skills.set('sweep', { ...w.skills.get('sweep')!, maxSteps: 3 });
    let continued = false;
    w.provider.handlers.set('sweep', (turn) => {
      if (turn.said.startsWith('This run was stopped')) {
        continued = true;
        return say('Carried on and finished.');
      }
      if (turn.said.startsWith('Your subagents have finished')) return say('All done.');
      // Wastes its steps instead of queueing anything.
      return turn.messages.at(-1)!.content.startsWith('This is your last turn')
        ? say('I ran out of steps.')
        : call('notes_fetch', {}, `fetch-${turn.step}`);
    });
    const run = await w.run();
    expect(run.state).toBe('stopped');
    expect(run.error).toContain('ran out of steps');

    await w.queue.continueRun(run.id);
    await w.queue.idle();
    expect(continued).toBe(true);
    expect(w.store.get(run.id)).toMatchObject({
      state: 'done',
      output: 'Carried on and finished.',
    });
    expect(w.store.get(run.id)!.error).toBeUndefined();
  });

  test('a parent that fails stops the run: running children stop at their next step and queued ones are held', async () => {
    w = await world({ notes: { n1: 'a', n2: 'b', n3: 'c' } });
    const childStarted = gate();
    const release = gate();
    w.provider.handlers.set('ingest', async (turn) => {
      if (turn.step === 0) {
        childStarted.resolve();
        await release.promise;
      }
      return childHandler(turn);
    });
    let failed = false;
    w.provider.handlers.set('sweep', async (turn) => {
      if (turn.step === 2 && !failed) {
        failed = true;
        await childStarted.promise;
        throw new Error('the parent fell over');
      }
      return parentHandler(turn);
    });
    const started = await w.queue.start({ scope: 'wf-1', skill: 'sweep' });
    while (w.store.get(started.id)!.state !== 'stopped') await settle();
    release.resolve();
    await w.queue.idle();

    const stopped = w.store.get(started.id)!;
    expect(stopped.error).toBe('the parent fell over');
    const children = w.children(started.id);
    // The two in flight finished the step they were on (the save) and stopped; the third never started.
    expect(children.map((c) => c.state).sort()).toEqual(['queued', 'stopped', 'stopped']);
    expect(w.saved.sort()).toEqual(['n1', 'n2']);
    for (const child of children.filter((c) => c.state === 'stopped')) {
      expect((await w.checkpoints.load(child.sessionId!))?.checkpoint.kind).toBe('step_tools');
    }

    await w.queue.continueRun(started.id);
    await w.queue.idle();
    expect(w.children(started.id).every((c) => c.state === 'done')).toBe(true);
    expect(w.store.get(started.id)!.state).toBe('done');
    // Carried on from their checkpoints: no note was saved twice.
    expect(w.saved.sort()).toEqual(['n1', 'n2', 'n3']);
  });

  test('only a stopped run can be continued', async () => {
    w = await world();
    const run = await w.run();
    await expect(w.queue.continueRun(run.id)).rejects.toBeInstanceOf(RunStateError);
  });

  test('cancel stops the parent and every child, and aborts what is in flight', async () => {
    w = await world();
    const reached = gate();
    const never = gate();
    w.provider.handlers.set('ingest', async (turn) => {
      reached.resolve();
      await never.promise;
      return childHandler(turn);
    });
    const started = await w.queue.start({ scope: 'wf-1', skill: 'sweep' });
    await reached.promise;
    while (w.store.get(started.id)!.state !== 'sleeping') await settle();
    expect(await w.queue.cancel(started.id, 'you stopped it')).toBe(4);
    never.resolve();
    await w.queue.idle();
    expect(w.store.get(started.id)).toMatchObject({ state: 'cancelled', error: 'you stopped it' });
    expect(w.children(started.id).every((c) => c.state === 'cancelled')).toBe(true);
    expect(w.saved).toEqual([]);
  });
});

describe('commands from another process', () => {
  test('a run cancelled in the store by another process is stopped here at the next tick', async () => {
    w = await world({ notes: { n1: 'a' } });
    const reached = gate();
    const never = gate();
    w.provider.handlers.set('ingest', async (turn) => {
      reached.resolve();
      await never.promise;
      return childHandler(turn);
    });
    const started = await w.queue.start({ scope: 'wf-1', skill: 'sweep' });
    await reached.promise;
    // The server's own queue, over the same store: it gives commands and claims nothing.
    const server = await world({
      store: w.store,
      harness: w.harness,
      lists: w.lists,
      commandOnly: true,
    });
    try {
      await server.queue.cancel(started.id, 'stopped from the screen');
    } finally {
      await server.checkpoints.close();
    }
    // The model call is still open. Only this queue noticing the cancel lets it come to rest.
    await w.queue.idle();
    never.resolve();
    expect(w.children(started.id)[0]).toMatchObject({
      state: 'cancelled',
      error: 'stopped from the screen',
    });
    expect(w.store.get(started.id)!.state).toBe('cancelled');
    expect(w.saved).toEqual([]);
  });

  test('a command-only queue never claims: what it starts and answers waits for the working queue', async () => {
    w = await world({ notes: { n1: 'a' } });
    w.grants.delete('notes.write');
    const server = await world({
      store: w.store,
      harness: w.harness,
      lists: w.lists,
      commandOnly: true,
    });
    try {
      const started = await server.queue.start({ scope: 'wf-1', skill: 'sweep' });
      await server.queue.idle();
      expect(w.store.get(started.id)!.state).toBe('queued');

      await w.queue.idle();
      expect(w.children(started.id)[0]!.state).toBe('paused');

      expect(await server.queue.answer(started.id, 'notes.write', true)).toBe(1);
      await server.queue.idle();
      // Released, and left for the queue that does the work.
      expect(w.children(started.id)[0]!.state).toBe('queued');
      await w.queue.idle();
      expect(w.children(started.id)[0]!.state).toBe('done');
      expect(w.store.get(started.id)!.state).toBe('done');
    } finally {
      await server.checkpoints.close();
    }
  });
});

describe('a parent whose wake-up was lost', () => {
  test('is woken at the next tick when the store failed on the last child rested', async () => {
    w = await world({ notes: { n1: 'a' } });
    const release = gate();
    w.provider.handlers.set('ingest', async (turn) => {
      await release.promise;
      return childHandler(turn);
    });
    const started = await w.queue.start({ scope: 'wf-1', skill: 'sweep' });
    while (w.store.get(started.id)!.state !== 'sleeping') await settle();

    // The store fails once, on childRested's listing of the children.
    const list = w.store.list.bind(w.store);
    let fail = true;
    w.store.list = (filter) => {
      if (fail && filter.rootId === started.id && filter.role === 'child' && !filter.states) {
        fail = false;
        throw new Error('database is locked');
      }
      return list(filter);
    };
    release.resolve();
    await w.queue.idle();
    expect(w.children(started.id).map((c) => c.state)).toEqual(['done']);

    await w.queue.tick();
    await w.queue.idle();
    expect(w.store.get(started.id)!.state).toBe('done');
  });

  test('is woken at the next tick when a command process stopped before its childRested', async () => {
    w = await world({ notes: { n1: 'a' } });
    w.grants.delete('notes.write');
    const started = await w.queue.start({ scope: 'wf-1', skill: 'sweep' });
    await w.queue.idle();
    const [child] = w.children(started.id);
    expect(child!.state).toBe('paused');
    expect(w.store.get(started.id)!.state).toBe('sleeping');

    // What a command process's answer() leaves when it stops between refusing
    // the child and its childRested.
    w.store.update(child!.id, ['paused'], { state: 'failed', error: 'not approved', pause: null });

    await w.queue.tick();
    await w.queue.idle();
    expect(w.store.get(started.id)!.state).toBe('done');
  });
});

describe('a worker that restarts', () => {
  test('a child cut off before any write is put back and carries on from its checkpoint', async () => {
    w = await world({ notes: { n1: 'a' } });
    const reached = gate();
    const never = gate();
    w.provider.handlers.set('ingest', async (turn) => {
      reached.resolve();
      await never.promise;
      return childHandler(turn);
    });
    const started = await w.queue.start({ scope: 'wf-1', skill: 'sweep' });
    await reached.promise;
    // The process dies: in flight is abandoned, and the rows are left as they were.
    await w.queue.stopLoop();
    never.resolve();
    expect(w.children(started.id)[0]!.state).toBe('running');

    w.provider.handlers.set('ingest', childHandler);
    const next = await world({ store: w.store, harness: w.harness, lists: w.lists });
    try {
      // The second queue shares the first's model, so its children are answered by the same handlers.
      next.skills.forEach((skill, name) => w.skills.set(name, skill));
      expect(await next.queue.recover()).toEqual({ requeued: 1, failed: 0 });
      await next.queue.idle();
      expect(w.children(started.id)[0]).toMatchObject({ state: 'done', attempts: 0 });
      expect(w.store.get(started.id)!.state).toBe('done');
    } finally {
      await next.queue.stopLoop();
      await next.checkpoints.close();
    }
  });

  test('a child stopped cleanly after a write carries on from its checkpoint without writing again', async () => {
    w = await world({ notes: { n1: 'a' } });
    const reached = gate();
    const never = gate();
    w.provider.handlers.set('ingest', async (turn) => {
      if (turn.step === 1) {
        reached.resolve();
        await never.promise;
      }
      return childHandler(turn);
    });
    const started = await w.queue.start({ scope: 'wf-1', skill: 'sweep' });
    await reached.promise;
    // A deploy: the worker is asked to stop, and the turn in flight saves where it got to.
    await w.queue.stopLoop();
    never.resolve();
    expect(w.saved).toEqual(['n1']);

    w.provider.handlers.set('ingest', childHandler);
    const asked = w.provider.calls.filter((c) => c.skill === 'ingest').length;
    const next = await world({
      store: w.store,
      harness: w.harness,
      lists: w.lists,
      idempotency: w.idempotency,
    });
    try {
      expect(await next.queue.recover()).toEqual({ requeued: 1, failed: 0 });
      await next.queue.idle();
      expect(w.children(started.id)[0]).toMatchObject({ state: 'done', attempts: 0 });
      expect(w.saved).toEqual(['n1']);
      // One more model call: the answer. The save was already in its transcript.
      expect(w.provider.calls.filter((c) => c.skill === 'ingest').length).toBe(asked + 1);
      expect(w.store.get(started.id)!.state).toBe('done');
    } finally {
      await next.queue.stopLoop();
      await next.checkpoints.close();
    }
  });

  test('a child killed after a write is failed rather than carried on, and a retry does not write twice', async () => {
    w = await world({ notes: { n1: 'a' } });
    const reached = gate();
    const never = gate();
    w.provider.handlers.set('ingest', async (turn) => {
      if (turn.step === 1) {
        reached.resolve();
        await never.promise;
      }
      return childHandler(turn);
    });
    const started = await w.queue.start({ scope: 'wf-1', skill: 'sweep' });
    await reached.promise;
    // Killed: nothing more is saved, so the last checkpoint says a turn was running and had written.
    const save = w.checkpoints.save.bind(w.checkpoints);
    w.checkpoints.save = () => Promise.reject(new Error('the process is gone'));
    await w.queue.stopLoop();
    w.checkpoints.save = save;
    never.resolve();
    expect(w.saved).toEqual(['n1']);

    w.provider.handlers.set('ingest', childHandler);
    let retried = false;
    w.provider.handlers.set('sweep', (turn) => {
      const failed = /failed: (\{.*\})/.exec(turn.said);
      if (failed && !retried) {
        retried = true;
        return call('subagents_queue', { skill: 'ingest', items: JSON.parse(failed[1]!) }, 'retry');
      }
      if (retried && turn.messages.at(-1)!.role === 'tool') return say('Retrying.');
      return parentHandler(turn);
    });
    const next = await world({
      store: w.store,
      harness: w.harness,
      lists: w.lists,
      idempotency: w.idempotency,
    });
    try {
      expect(await next.queue.recover()).toEqual({ requeued: 0, failed: 1 });
      await next.queue.idle();
      const children = w.children(started.id);
      expect(children.map((c) => c.state)).toEqual(['failed', 'done']);
      expect(children[0]!.error).toContain('restarted after this run had made a change');
      // The retry asked for the same save; the kept result answered it.
      expect(w.saved).toEqual(['n1']);
      expect(w.store.get(started.id)!.state).toBe('done');
    } finally {
      await next.queue.stopLoop();
      await next.checkpoints.close();
    }
  });
});

describe('repeats', () => {
  test('dedupe "workflow" skips what an earlier run of the same workflow finished', async () => {
    w = await world();
    w.provider.handlers.set('sweep', (turn) =>
      turn.step === 1
        ? call(
            'subagents_queue',
            { skill: 'ingest', items: turn.last, dedupe: 'workflow' },
            'queue'
          )
        : parentHandler(turn)
    );
    await w.run();
    w.notes.set('n4', 'a new note');
    const second = await w.run();
    expect(Object.keys(states(w.children(second.id)))).toEqual(['n4']);
    expect(w.saved.sort()).toEqual(['n1', 'n2', 'n3', 'n4']);
  });

  test('the same list queued twice in one run is queued once', async () => {
    w = await world();
    w.provider.handlers.set('sweep', (turn) => {
      if (turn.step === 2) {
        const list = JSON.parse(turn.messages.filter((m) => m.role === 'tool')[0]!.content);
        return call('subagents_queue', { skill: 'ingest', items: list }, 'again');
      }
      if (turn.step === 3) return say('Queued.');
      return parentHandler(turn);
    });
    const run = await w.run();
    expect(w.children(run.id)).toHaveLength(3);
    const second = w.provider.calls.filter((c) => c.skill === 'sweep')[3]!.messages.at(-1)!;
    expect(JSON.parse(second.content)).toMatchObject({ queued: 0, skipped: 3 });
  });

  test('a write made twice on purpose is two writes', async () => {
    w = await world({ notes: { n1: 'a' } });
    w.provider.handlers.set('ingest', (turn) =>
      turn.step < 2
        ? call('notes_save', { note: 'same' }, `save-${turn.step}`)
        : call('submit_result', { outcome: 'saved' }, 'submit')
    );
    await w.run();
    expect(w.saved).toEqual(['same', 'same']);
  });
});

describe("the parent's other tools", () => {
  test('state is staged, and kept only when the run finishes', async () => {
    w = await world({ notes: {} });
    w.provider.handlers.set('sweep', (turn) => {
      if (turn.step === 0) return call('workflow_state_get', {}, 'get');
      if (turn.step === 1) return call('workflow_state_set', { value: { cursor: 7 } }, 'set');
      if (turn.step === 2) return call('workflow_state_get', {}, 'get2');
      return say('Done.');
    });
    const run = await w.run();
    const results = w.provider.calls
      .at(-1)!
      .messages.filter((m) => m.role === 'tool')
      .map((m) => JSON.parse(m.content));
    expect(results).toEqual([{ value: null }, { staged: true }, { value: { cursor: 7 } }]);
    expect(run.state).toBe('done');
    expect(w.store.state('wf-1')).toEqual({ cursor: 7 });

    // A run that is cancelled leaves the kept state as it was.
    w.provider.handlers.set('sweep', (turn) =>
      turn.step === 0 ? call('workflow_state_set', { value: { cursor: 99 } }, 'set') : say('Done.')
    );
    const second = await w.queue.start({ scope: 'wf-1', skill: 'sweep' });
    await w.queue.cancel(second.id);
    await w.queue.idle();
    expect(w.store.state('wf-1')).toEqual({ cursor: 7 });
  });

  test('reference_create gives text a home and its list can be queued', async () => {
    w = await world({ notes: {} });
    w.provider.handlers.set('sweep', (turn) => {
      if (turn.said.startsWith('Your subagents have finished')) return say('All done.');
      if (turn.step === 0)
        return call(
          'reference_create',
          { items: [{ text: 'question one' }, { text: 'question two' }] },
          'create'
        );
      if (turn.step === 1)
        return call('subagents_queue', { skill: 'ingest', items: turn.last }, 'queue');
      return say('Queued.');
    });
    w.provider.handlers.set('ingest', () =>
      call('submit_result', { outcome: 'rejected' }, 'submit')
    );
    const run = await w.run();
    const children = w.children(run.id);
    expect(children).toHaveLength(2);
    expect(children[0]!.items[0]!.ref.kind).toBe('scratch');
    const read = w.provider.calls
      .find((c) => c.skill === 'ingest')!
      .messages.find((m) => m.role === 'user')!;
    expect(read.content).toMatch(/question (one|two)/);
  });

  test('a skill the parent may not queue, and content the child cannot read, are refused', async () => {
    w = await world();
    w.skills.set('sweep', { ...w.skills.get('sweep')!, subagentSkills: ['reduce'] });
    const run = await w.run();
    const refused = w.provider.calls.filter((c) => c.skill === 'sweep')[2]!.messages.at(-1)!;
    expect(refused.content).toContain('may not queue "ingest"');
    expect(w.children(run.id)).toEqual([]);
  });

  test("a child holds none of the parent's tools", async () => {
    w = await world({ notes: { n1: 'a' } });
    w.provider.handlers.set('ingest', (turn) =>
      turn.step === 0
        ? call(
            'subagents_queue',
            { skill: 'ingest', items: { kind: 'list', id: 'list-1' } },
            'nested'
          )
        : call('submit_result', { outcome: 'rejected' }, 'submit')
    );
    await w.run();
    const told = w.provider.calls
      .filter((c) => c.skill === 'ingest')
      .at(-1)!
      .messages.at(-1)! as ChatMessage;
    expect(told.content).toContain('unknown tool "subagents_queue"');
  });
});

describe('private content', () => {
  test('a run that resolves a private source is marked private, and is run as one', async () => {
    w = await world({ notes: { 'private-1': 'a secret', n2: 'open' } });
    const run = await w.run();
    const [secret, open] = w.children(run.id);
    expect(secret!.private).toBe(true);
    expect(open!.private).toBeUndefined();
    expect(w.around.find((a) => a.run === secret!.id)).toMatchObject({
      private: true,
      resolved: 1,
    });
    expect(w.around.find((a) => a.run === open!.id)).toMatchObject({ private: false, resolved: 1 });
  });
});

describe('what a parent is told of the runs that failed', () => {
  const child = (key: string, state: HeadlessRun['state'], error?: string): HeadlessRun => ({
    id: `run-${key}`,
    role: 'child',
    rootId: 'root',
    scope: 'sweep',
    batchId: 'b1',
    skill: 'ingest',
    skillRevision: 1,
    key,
    params: {},
    items: [{ key, ref: { kind: 'note', id: key } }],
    state,
    attempts: state === 'done' ? 0 : 1,
    ...(state === 'done' ? { output: { outcome: 'saved', secret: `answer of ${key}` } } : {}),
    ...(error ? { error } : {}),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  const skills = { get: () => undefined };
  const report = async (children: HeadlessRun[]) =>
    reportBatches(children, skills, new InMemoryListStore(), 'root');

  test('nothing is said of failures when none failed', async () => {
    const reports = await report([child('n1', 'done'), child('n2', 'done')]);
    expect(reports[0]!.failedRuns).toBeUndefined();
    expect(reports[0]!.failedRunsMore).toBeUndefined();
    expect(wakeMessage(reports)).not.toContain('failed runs:');
  });

  test('each failed run is named by its key and its error, and by nothing else', async () => {
    const reports = await report([
      child('n1', 'done'),
      child('n2', 'failed', 'the model answered nonsense'),
      child('n3', 'dead', 'Ran out of steps (6)\n  before finishing'),
      child('n4', 'failed'),
      child('n5', 'cancelled', 'stopped by a person'),
    ]);
    expect(reports[0]!.failedRuns).toEqual([
      { key: 'n2', error: 'the model answered nonsense' },
      { key: 'n3', error: 'Ran out of steps (6) before finishing' },
      { key: 'n4', error: 'no error recorded' },
    ]);
    expect(reports[0]!.failedRunsMore).toBeUndefined();
    const text = wakeMessage(reports);
    expect(text).toContain(
      [
        '  failed runs:',
        '    n2 → the model answered nonsense',
        '    n3 → Ran out of steps (6) before finishing',
        '    n4 → no error recorded',
      ].join('\n')
    );
    expect(text).not.toContain(' more\n');
    // Still no child content: neither an answer nor an input.
    expect(text).not.toContain('answer of');
    expect(text).not.toContain('"kind":"note"');
  });

  test('past the cap the rest are counted, not named', async () => {
    const failed = Array.from({ length: FAILED_RUNS_NAMED + 3 }, (_, i) =>
      child(`n${i + 1}`, 'failed', `error ${i + 1}`)
    );
    const reports = await report(failed);
    expect(reports[0]!.failedRuns).toHaveLength(FAILED_RUNS_NAMED);
    expect(reports[0]!.failedRunsMore).toBe(3);
    const text = wakeMessage(reports);
    expect(text).toContain(
      `    n${FAILED_RUNS_NAMED} → error ${FAILED_RUNS_NAMED}\n    and 3 more`
    );
    expect(text).not.toContain(`n${FAILED_RUNS_NAMED + 1} →`);
  });

  test('a long error is cut short', async () => {
    const reports = await report([child('n1', 'failed', 'x'.repeat(FAILED_ERROR_CHARS * 2))]);
    const error = reports[0]!.failedRuns![0]!.error;
    expect(error).toHaveLength(FAILED_ERROR_CHARS);
    expect(error).toBe(`${'x'.repeat(FAILED_ERROR_CHARS - 1)}…`);
    expect(wakeMessage(reports)).toContain(`    n1 → ${error}\n`);
  });
});

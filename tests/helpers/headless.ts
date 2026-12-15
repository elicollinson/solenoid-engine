/**
 * A headless queue over in-memory stores and a model that answers by skill,
 * for tests. No network.
 */
import { z } from 'zod';
import { AppSettingsSchema } from '../../src/config/index.js';
import {
  type AgentTool,
  type ChatMessage,
  type ChatOptions,
  type ChatProvider,
  defineTool,
} from '../../src/core/index.js';
import type { PermissionMode } from '../../src/harness/index.js';
import {
  type Harness,
  type HeadlessRun,
  InMemoryIdempotencyStore,
  InMemoryListStore,
  InMemoryQueueStore,
  InMemoryScratchStore,
  ReferenceRegistry,
  ReferenceResolutionError,
  type RunState,
  type RunSurroundings,
  SUBAGENT_OUTPUT_KIND,
  type Skill,
  SqliteCheckpointStore,
  SubagentQueue,
  type SubagentQueueOptions,
  contentHash,
  createHarness,
  scratchResolver,
  subagentOutputResolver,
} from '../../src/harness/index.js';
import { call, say } from './scripted-provider.js';

/** What a model call is answered with, given the conversation so far. */
export type Handler = (turn: {
  messages: ChatMessage[];
  /** Assistant turns already in the conversation. */
  step: number;
  /** The last tool result, parsed when it is JSON. */
  last: unknown;
  /** The ids of the items in the opening message. */
  items: string[];
  /** The newest user message. */
  said: string;
}) => ChatMessage | Promise<ChatMessage>;

/** Answers each call with the handler of the skill whose prompt the conversation opens with. */
export class SkillProvider implements ChatProvider {
  readonly providerName = 'skills';
  readonly calls: Array<{ skill: string; messages: ChatMessage[] }> = [];
  readonly handlers = new Map<string, Handler>();

  async chat(messages: ChatMessage[], opts: ChatOptions): Promise<ChatMessage> {
    const system = messages.find((m) => m.role === 'system')?.content ?? '';
    const skill = /^SKILL:(\S+)/.exec(system)?.[1] ?? 'unknown';
    this.calls.push({ skill, messages: messages.map((m) => ({ ...m })) });
    const handler = this.handlers.get(skill);
    if (!handler) throw new Error(`No handler for skill ${skill}`);
    const tools = messages.filter((m) => m.role === 'tool');
    const lastTool = tools.at(-1)?.content;
    let last: unknown = lastTool;
    try {
      last = lastTool === undefined ? undefined : JSON.parse(lastTool);
    } catch {}
    const users = messages.filter((m) => m.role === 'user');
    const opening = users[0]?.content ?? '';
    const reply = await handler({
      messages,
      step: messages.filter((m) => m.role === 'assistant').length,
      last,
      items: [...opening.matchAll(/^## Item \d+: \w+:(\S+)/gm)].map((m) => m[1]!),
      said: users.at(-1)?.content ?? '',
    });
    if (opts.signal?.aborted) throw new Error('aborted');
    return reply;
  }
}

export interface World {
  provider: SkillProvider;
  store: InMemoryQueueStore;
  lists: InMemoryListStore;
  scratch: InMemoryScratchStore;
  idempotency: InMemoryIdempotencyStore;
  checkpoints: SqliteCheckpointStore;
  harness: Harness;
  queue: SubagentQueue;
  skills: Map<string, Skill>;
  grants: Map<string, PermissionMode>;
  /** Notes by id: the content children work on. */
  notes: Map<string, string>;
  /** Every note a child saved, in order. */
  saved: string[];
  changes: Array<{ id: string; role: string; from: RunState | undefined; to: RunState }>;
  around: Array<{ run: string; private: boolean; resolved: number }>;
  clock: { now: number };
  /** Start a run of the parent skill and wait until nothing more can happen. */
  run(params?: Record<string, unknown>): Promise<HeadlessRun>;
  children(rootId: string): HeadlessRun[];
  close(): Promise<void>;
}

export const PARENT: Skill = {
  name: 'sweep',
  description: 'Fetch the notes and have one subagent ingest each of them.',
  instructions: 'Fetch the notes, queue ingest over the list, then end your turn.',
  subagentSkills: ['ingest', 'reduce'],
  inputs: [{ name: 'window', label: 'Window', kind: 'text', default: 'today' }],
  maxSteps: 8,
  revision: 1,
};

export const CHILD: Skill = {
  name: 'ingest',
  description: 'Ingest one note: decide whether it is worth keeping and save it.',
  instructions: 'Read the note, save it if it is worth keeping, and say which you did.',
  capabilities: ['notes.write'],
  inputs: [{ name: 'note', label: 'Note', kind: 'ref', accepts: ['text'] }],
  output: [{ name: 'outcome', kind: 'enum', values: ['saved', 'rejected'] }],
  maxSteps: 6,
  revision: 1,
};

export const REDUCER: Skill = {
  name: 'reduce',
  description: 'Read several results and write one line that sums them up.',
  instructions: 'Read every result you are given and answer with one line.',
  inputs: [{ name: 'results', label: 'Results', kind: 'ref', accepts: ['text'], max: 10 }],
  maxSteps: 4,
  revision: 1,
};

/** The parent's usual turn: fetch, queue, stop; and a short account when woken. */
export const parentHandler: Handler = ({ step, last, said }) => {
  if (said.startsWith('Your subagents have finished')) return say('All done.');
  if (said.startsWith('This run was stopped')) return say('Carried on and finished.');
  if (step === 0) return call('notes_fetch', {}, 'fetch');
  if (step === 1) return call('subagents_queue', { skill: 'ingest', items: last }, 'queue');
  return say('Queued.');
};

/** The child's usual turn: save its note, then answer. */
export const childHandler: Handler = ({ step, items }) =>
  step === 0
    ? call('notes_save', { note: items[0] }, `save-${items[0]}`)
    : call('submit_result', { outcome: 'saved' }, `submit-${items[0]}`);

export async function world(
  options: Partial<SubagentQueueOptions> & { notes?: Record<string, string> } = {}
): Promise<World> {
  const { notes: seed, ...queueOptions } = options;
  const provider = new SkillProvider();
  const clock = { now: Date.parse('2026-11-30T12:00:00Z') };
  const now = () => new Date(clock.now);
  const store = checkedTransitions(new InMemoryQueueStore(now));
  const lists = new InMemoryListStore();
  const scratch = new InMemoryScratchStore();
  const idempotency = new InMemoryIdempotencyStore();
  const checkpoints = new SqliteCheckpointStore(':memory:');
  const notes = new Map(
    Object.entries(seed ?? { n1: 'first note', n2: 'second note', n3: 'third note' })
  );
  const saved: string[] = [];
  const skills = new Map<string, Skill>([PARENT, CHILD, REDUCER].map((s) => [s.name, { ...s }]));
  const grants = new Map<string, PermissionMode>([['notes.write', 'allow']]);
  const changes: World['changes'] = [];
  const around: World['around'] = [];

  const references = new ReferenceRegistry()
    .register('note', {
      media: ['text'],
      exists: (ref) => notes.has(ref.id),
      resolve: async (ref) => {
        const text = notes.get(ref.id);
        if (text === undefined) {
          throw new ReferenceResolutionError('missing', ref, `note:${ref.id} no longer exists`);
        }
        return {
          mediaType: 'text/plain',
          text,
          hash: contentHash(text),
          size: text.length,
          private: ref.id.startsWith('private'),
        };
      },
    })
    .register('photo', {
      media: ['image'],
      resolve: async () => ({
        mediaType: 'image/png',
        bytes: new Uint8Array([1]),
        hash: 'h',
        size: 1,
        private: false,
      }),
    })
    .register('scratch', scratchResolver(scratch))
    .register(SUBAGENT_OUTPUT_KIND, subagentOutputResolver(store));

  const tools: Record<string, AgentTool[]> = {
    sweep: [
      defineTool({
        name: 'notes_fetch',
        description: 'Fetch the notes to work on, as a list reference of them.',
        kind: 'read',
        schema: z.object({}),
        execute: () =>
          lists.create({
            items: [...notes.keys()].map((id) => ({ key: id, ref: { kind: 'note', id } })),
          }),
      }),
    ],
    ingest: [
      defineTool({
        name: 'notes_save',
        description: 'Save one note into the notes that are kept for good.',
        kind: 'write',
        schema: z.object({ note: z.string() }),
        execute: ({ note }) => {
          saved.push(note);
          return { saved: note, count: saved.length };
        },
      }),
      defineTool({
        name: 'calendar_create',
        description: 'Create a calendar event, which this skill never declared.',
        kind: 'write',
        schema: z.object({}),
        execute: () => 'created',
      }),
    ],
    reduce: [],
  };

  const harness = await createHarness(
    AppSettingsSchema.parse({ screening: { enabled: false }, checkpoints: { enabled: true } }),
    {
      checkpointStore: checkpoints,
      routes: [{ client: provider, model: 'scripted' }],
      screener: null,
      baseTools: [],
      references,
    }
  );

  provider.handlers.set('sweep', parentHandler);
  provider.handlers.set('ingest', childHandler);
  provider.handlers.set('reduce', () => say('A line that sums them up.'));

  let nextId = 1;
  const queue = new SubagentQueue({
    harness,
    store,
    skills: { get: (name) => skills.get(name) },
    references,
    lists,
    scratch,
    idempotency,
    profileFor: (skill) => ({
      name: `workflow/${skill.name}`,
      systemPrompt: `SKILL:${skill.name}\n${skill.instructions}`,
      tools: tools[skill.name] ?? [],
    }),
    grant: (_run, capability) => grants.get(capability),
    around: (run, surroundings: RunSurroundings, fn) => {
      around.push({
        run: run.id,
        private: surroundings.private,
        resolved: surroundings.resolved.length,
      });
      return fn();
    },
    now,
    newId: () => `id-${nextId++}`,
    worker: 'test-worker',
    onChange: (run, previous) => {
      changes.push({ id: run.id, role: run.role, from: previous, to: run.state });
    },
    ...queueOptions,
  });

  return {
    provider,
    store,
    lists,
    scratch,
    idempotency,
    checkpoints,
    harness,
    queue,
    skills,
    grants,
    notes,
    saved,
    changes,
    around,
    clock,
    async run(params) {
      const started = await queue.start({ scope: 'wf-1', skill: 'sweep', params });
      await queue.idle();
      return store.get(started.id)!;
    },
    children: (rootId) => store.list({ rootId, role: 'child' }),
    close: async () => {
      await queue.stopLoop();
      await harness.close();
    },
  };
}

/**
 * Every change of state the queue may make, by role: the table of the
 * Dafny model verification/dafny/models/runLifecycle.dfy (`Step`), whose
 * proofs rest on it. A store from `world()` fails any test whose queue
 * makes a change not listed here, so every queue test checks the table.
 */
const OPEN: readonly RunState[] = ['queued', 'running', 'sleeping', 'paused', 'stopped'];
export function allowedStep(role: 'parent' | 'child', from: RunState, to: RunState): boolean {
  const among = (xs: readonly RunState[], x: RunState) => xs.includes(x);
  return (
    (from === 'queued' && to === 'running') ||
    (from === 'running' && among(['cancelled', 'stopped', 'paused', 'queued', 'done'], to)) ||
    (role === 'parent' &&
      from === 'running' &&
      among(['stopped', 'sleeping', 'queued', 'done'], to)) ||
    (role === 'child' &&
      among(['running', 'paused', 'queued', 'stopped'], from) &&
      among(['failed', 'dead'], to)) ||
    (role === 'parent' && from === 'sleeping' && to === 'queued') ||
    (among(OPEN, from) && to === 'cancelled') ||
    (from === 'stopped' && to === 'queued') ||
    (from === 'paused' && to === 'queued') ||
    (role === 'child' && from === 'paused' && to === 'failed') ||
    (from === 'running' && to === 'queued')
  );
}

function checkedTransitions(store: InMemoryQueueStore): InMemoryQueueStore {
  const update = store.update.bind(store);
  store.update = (id, from, patch) => {
    const before = store.get(id);
    if (from === undefined && patch.state !== undefined) {
      throw new Error(`An unchecked update moved ${id} to ${patch.state}`);
    }
    const moved = update(id, from, patch);
    if (moved && before && patch.state !== undefined && patch.state !== before.state) {
      if (!allowedStep(before.role, before.state, patch.state)) {
        throw new Error(
          `${before.role} ${id} moved ${before.state} -> ${patch.state}, which the lifecycle model does not allow`
        );
      }
    }
    return moved;
  };
  return store;
}

/** A promise and the means to settle it, for holding a model call open. */
export function gate<T = void>() {
  return Promise.withResolvers<T>();
}

/** Resolves on a later turn of the event loop, so work in flight can advance. */
export const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

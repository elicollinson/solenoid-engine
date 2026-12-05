/**
 * The parent's tools
 *
 * What a top-level headless run holds besides its skill's own tools: the
 * means to fan work out and to keep a little state between runs. They are
 * built for one run and bound to it, are in no tool group, and are never
 * given to a child, so depth stays at one.
 *
 *   subagents_queue      one child per item (or group) of a list
 *   subagents_status     counts by state, per batch
 *   subagents_cancel     stop children that have not finished
 *   reference_create     give text a home and answer with a list of it
 *   workflow_state_get   what an earlier run left
 *   workflow_state_set   what this run leaves, kept only if it finishes
 *
 * There is no tool to wait and none to read a result: a parent whose turn
 * ends with children going is put to sleep and woken with a summary, and
 * whoever holds the content does the work on it.
 */
import { z } from 'zod';
import { type AgentTool, defineTool } from '../../core/index.js';
import {
  type ListItem,
  type ListStore,
  type ReferenceRegistry,
  type ScratchStore,
  contentHash,
  describeReference,
} from '../references.js';
import { type Skill, parseSkillParams, skillDefinitionProblems, skillRefField } from '../skills.js';
import type { HeadlessSkillSource } from './summary.js';
import {
  type BatchStatus,
  type HeadlessRun,
  LIVE_STATES,
  type NewRun,
  type QueueStore,
} from './types.js';

export const PARENT_TOOL_NAMES = [
  'subagents_queue',
  'subagents_status',
  'subagents_cancel',
  'reference_create',
  'workflow_state_get',
  'workflow_state_set',
] as const;

/** The most children one call may queue. A catch-up run is a thousand; this is a typo guard. */
export const MAX_QUEUE_ITEMS = 5_000;
/** Rejections spelled out in an answer; the rest are counted. */
const MAX_REJECTIONS_LISTED = 20;
/** A group's key is its items' keys joined, unless that would be unwieldy. */
const MAX_JOINED_KEY = 200;

export interface ParentToolContext {
  /** The parent run these tools are bound to. */
  run: HeadlessRun;
  /** The parent's skill. */
  skill: Skill;
  store: QueueStore;
  lists: ListStore;
  scratch: ScratchStore;
  skills: HeadlessSkillSource;
  references: ReferenceRegistry;
  /** How many task failures an item may have before it is dead. */
  maxAttempts: number;
  newId: () => string;
  /** Counts for the run's batches. */
  status: () => Promise<BatchStatus[]>;
  /** Cancel the run's unfinished children, or those of one batch. Answers how many. */
  cancel: (batchId?: string) => Promise<number>;
  /** Called after children were queued, so idle slots pick them up. */
  queued: () => void;
  /**
   * The host's own reason not to queue this skill now, if it has one: a skill
   * edited since a person last approved it, say. Answers the sentence the
   * parent is told, or undefined to let it through.
   */
  mayQueue?: (skill: Skill) => string | undefined | Promise<string | undefined>;
}

const groupKey = (items: readonly ListItem[]): string => {
  if (items.length === 1) return items[0]!.key;
  const joined = items.map((item) => item.key).join('+');
  return joined.length <= MAX_JOINED_KEY ? joined : `group:${contentHash(joined).slice(0, 32)}`;
};

export interface QueueRequest {
  skill: string;
  items: { kind: 'list'; id: string };
  params?: Record<string, unknown>;
  group?: number;
  dedupe?: 'run' | 'workflow';
}

export interface QueueResult {
  batchId: string;
  queued: number;
  skipped: number;
  rejected: Array<{ key: string; reason: string }>;
  rejectedCount: number;
}

/**
 * Queue one child per item (or group of items) of a list. Every item is
 * checked now rather than when its child starts: a reference that names
 * nothing, or content the child skill cannot read, is rejected with the
 * reason instead of costing a slot later.
 */
export async function queueSubagents(
  context: ParentToolContext,
  request: QueueRequest
): Promise<QueueResult> {
  const { run, skill: parent, store } = context;
  if (!(parent.subagentSkills ?? []).includes(request.skill)) {
    throw new Error(
      `"${parent.name}" may not queue "${request.skill}". It may queue: ${(parent.subagentSkills ?? []).join(', ') || 'nothing'}.`
    );
  }
  const child = await context.skills.get(request.skill);
  if (!child || child.enabled === false) {
    throw new Error(`The skill "${request.skill}" does not exist or is switched off.`);
  }
  const refusal = await context.mayQueue?.(child);
  if (refusal) throw new Error(refusal);
  const problems = skillDefinitionProblems(child);
  if (problems.length)
    throw new Error(`The skill "${child.name}" is not sound: ${problems.join('; ')}`);
  const field = skillRefField(child);
  if (!field)
    throw new Error(
      `The skill "${child.name}" takes no content, so it cannot be queued over a list.`
    );
  const parsed = parseSkillParams(child, request.params);
  if (!parsed.ok) throw new Error(`Parameters for "${child.name}": ${parsed.error}`);
  const items = await context.lists.read(request.items.id);
  if (!items)
    throw new Error(
      `There is no list ${request.items.id}. Pass a list exactly as a tool returned it.`
    );
  if (items.length > MAX_QUEUE_ITEMS) {
    throw new Error(
      `That list holds ${items.length} items; one call queues at most ${MAX_QUEUE_ITEMS}.`
    );
  }

  const rejected: QueueResult['rejected'] = [];
  const accepted: ListItem[] = [];
  for (const item of items) {
    const reason = !context.references.has(item.ref.kind)
      ? `no resolver for "${item.ref.kind}" references`
      : !context.references.media(item.ref.kind).some((media) => field.accepts.includes(media))
        ? `${child.name} reads ${field.accepts.join(' or ')}, and ${describeReference(item.ref)} is ${context.references.media(item.ref.kind).join(' or ')}`
        : !(await context.references.exists(item.ref))
          ? `${describeReference(item.ref)} no longer exists`
          : undefined;
    if (reason) rejected.push({ key: item.key, reason });
    else accepted.push(item);
  }

  // The runner closes a group early rather than hand a child more than it takes.
  const size = Math.max(1, Math.min(request.group ?? 1, field.max ?? 1));
  const groups: ListItem[][] = [];
  for (let i = 0; i < accepted.length; i += size) groups.push(accepted.slice(i, i + size));

  const revision = child.revision ?? 1;
  // Work that is going or finished in this run is not queued again. A key
  // that failed may be: queueing the failed list is how a parent retries.
  const inRun = new Set(
    (await store.list({ rootId: run.id, role: 'child', skill: child.name }))
      .filter((r) => r.state !== 'failed' && r.state !== 'cancelled')
      .map((r) => r.key)
  );
  const batchId = context.newId();
  const fresh: NewRun[] = [];
  let skipped = 0;
  for (const group of groups) {
    const key = groupKey(group);
    if (inRun.has(key)) {
      skipped++;
      continue;
    }
    const record = await store.key(run.scope, child.name, key);
    const sameRevision = record?.revision === revision;
    if (record?.outcome === 'dead' && sameRevision) {
      rejected.push({
        key,
        reason: `failed ${record.attempts} times; skipped until ${child.name} is changed`,
      });
      continue;
    }
    if (request.dedupe === 'workflow' && record?.outcome === 'done') {
      skipped++;
      continue;
    }
    inRun.add(key);
    fresh.push({
      id: context.newId(),
      role: 'child',
      rootId: run.id,
      scope: run.scope,
      batchId,
      skill: child.name,
      skillRevision: revision,
      key,
      params: parsed.params,
      items: group,
      attempts: sameRevision ? (record?.attempts ?? 0) : 0,
    });
  }
  if (fresh.length) {
    await store.insert(fresh);
    context.queued();
  }
  return {
    batchId,
    queued: fresh.length,
    skipped,
    rejected: rejected.slice(0, MAX_REJECTIONS_LISTED),
    rejectedCount: rejected.length,
  };
}

/** The tools of one parent run. */
export function parentTools(context: ParentToolContext): AgentTool[] {
  const { run, store } = context;
  return [
    defineTool({
      name: 'subagents_queue',
      description:
        'Queue subagents: one per item of a list, each running the named skill on that item. Pass the list exactly as a tool returned it ({"kind":"list","id":...}); you never read or copy the items yourself. Answers with how many were queued, how many were skipped as already queued, and any items rejected with the reason. Subagents run in the background, two at a time. After queueing, end your turn: you are woken with a summary when they have all finished. Use group to give one subagent several items (a reducer over many results), and dedupe "workflow" to skip items an earlier run of this workflow already finished.',
      kind: 'internal',
      schema: z.object({
        skill: z
          .string()
          .min(1)
          .describe('The skill each subagent runs. One your instructions name.'),
        items: z
          .object({ kind: z.literal('list'), id: z.string().min(1), count: z.number().optional() })
          .describe('A list reference, exactly as a tool returned it.'),
        params: z
          .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
          .optional()
          .describe(
            "Plain parameters for the subagent skill, by name. Never content: content is the list's items."
          ),
        group: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(1)
          .describe(
            'How many items one subagent receives. 1 unless the skill reads several at once.'
          ),
        dedupe: z
          .enum(['run', 'workflow'])
          .default('run')
          .describe(
            '"run" skips items already going or finished in this run (a failed item is queued again: that is a retry). "workflow" also skips items an earlier run finished.'
          ),
      }),
      execute: async (args, tool) => {
        const result = await queueSubagents(context, args);
        tool.commit();
        return result;
      },
    }),
    defineTool({
      name: 'subagents_status',
      description:
        'Where the subagents of this run stand: for each batch, how many are queued, running, paused, done, failed and so on, with a tally of their answers so far. You do not need to call this to wait: end your turn and you are woken when they finish.',
      kind: 'internal',
      schema: z.object({}),
      execute: async () => ({ batches: await context.status() }),
    }),
    defineTool({
      name: 'subagents_cancel',
      description:
        'Cancel subagents of this run that have not finished: all of them, or those of one batch. Finished subagents and what they wrote are left as they are. Answers with how many were cancelled.',
      kind: 'internal',
      schema: z.object({
        batchId: z
          .string()
          .optional()
          .describe('Cancel only this batch. Omit to cancel every unfinished subagent.'),
      }),
      execute: async ({ batchId }, tool) => {
        const cancelled = await context.cancel(batchId);
        tool.commit();
        return { cancelled };
      },
    }),
    defineTool({
      name: 'reference_create',
      description:
        'Give text you wrote a home and get a list of it back, so it can be handed to subagents with subagents_queue. One list item per text. Use it for content that exists nowhere else, such as a set of questions you composed; content that already has a home is passed by the list a fetch tool returned.',
      kind: 'internal',
      schema: z.object({
        items: z
          .array(z.object({ text: z.string().min(1).max(100_000) }))
          .min(1)
          .max(500)
          .describe('The texts, one per item.'),
      }),
      execute: async ({ items }, tool) => {
        // Read again: the run turns private the moment a private source is resolved into it.
        const isPrivate = Boolean((await store.get(run.id))?.private);
        const listed: ListItem[] = [];
        for (const item of items) {
          const ref = await context.scratch.put({
            text: item.text,
            private: isPrivate,
            rootId: run.id,
          });
          listed.push({ key: `scratch:${ref.id.slice(0, 16)}`, ref });
        }
        tool.commit();
        return context.lists.create({ items: listed, rootId: run.id, private: isPrivate });
      },
    }),
    defineTool({
      name: 'workflow_state_get',
      description:
        'Read the small piece of state this workflow keeps between runs, such as how far an earlier run got. Answers {"value": null} when nothing has been kept.',
      kind: 'internal',
      schema: z.object({}),
      execute: async () => {
        const staged = await store.stagedState(run.id);
        return { value: (staged ? staged.value : await store.state(run.scope)) ?? null };
      },
    }),
    defineTool({
      name: 'workflow_state_set',
      description:
        'Set the state this workflow keeps between runs. It is staged: it replaces the kept state only if this run finishes, so a run that fails or is cancelled leaves the earlier state as it was. Keep it small: a cursor or a timestamp, never content.',
      kind: 'internal',
      schema: z.object({
        value: z.any().describe('The whole new state, as JSON. It replaces what was kept.'),
      }),
      execute: async ({ value }, tool) => {
        if (JSON.stringify(value ?? null).length > 20_000) {
          throw new Error(
            'Workflow state is limited to 20,000 characters of JSON. Keep a cursor, not content.'
          );
        }
        await store.stageState(run.id, value ?? null);
        tool.commit();
        return { staged: true };
      },
    }),
  ];
}

/** The run's unfinished children, or those of one batch. */
export async function liveChildren(
  store: QueueStore,
  rootId: string,
  batchId?: string
): Promise<HeadlessRun[]> {
  return store.list({
    rootId,
    role: 'child',
    states: LIVE_STATES,
    ...(batchId ? { batchId } : {}),
  });
}

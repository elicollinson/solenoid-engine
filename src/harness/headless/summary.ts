import { authoredText } from '@elicollinson/solenoid-security';
import { HEADLESS_PARENT_GUIDE, HEADLESS_ROLE } from '../prompt.js';
/**
 * What a parent is told about its children
 *
 * A parent never reads a child's answer. When its children have all come to
 * rest it is woken with a summary: per batch, how many ended how, a tally of
 * each enum field of their answers, and two lists it can queue more work on:
 * the results (one `subagent_output` reference per finished child) and the
 * failed (the original inputs of those that did not finish). Those that did
 * not finish are also named, each by its key and its error, so the parent's
 * account can say which they were.
 */
import {
  type ListItem,
  type ListReference,
  type ListStore,
  ReferenceResolutionError,
  type ResolverRegistration,
  contentHash,
  describeReference,
} from '../references.js';
import { type Skill, formatSkillBody, tallyOutputs } from '../skills.js';
import type { ToolGroup } from '../toolGroups.js';
import type { Awaitable, BatchStatus, HeadlessRun, QueueStore, RunState } from './types.js';

export const SUBAGENT_OUTPUT_KIND = 'subagent_output';

/** The skills headless work is defined by. Unlike a SkillStore, it answers for a disabled skill too. */
export interface HeadlessSkillSource {
  get(name: string): Awaitable<Skill | undefined>;
}

/** The resolver for a finished child's answer, as JSON text. */
export function subagentOutputResolver(store: QueueStore): ResolverRegistration {
  const find = async (id: string) => {
    const run = await store.get(id);
    return run?.state === 'done' ? run : undefined;
  };
  return {
    media: ['text'],
    exists: async (ref) => Boolean(await find(ref.id)),
    resolve: async (ref) => {
      const run = await find(ref.id);
      if (!run) {
        throw new ReferenceResolutionError(
          'missing',
          ref,
          `${describeReference(ref)} is gone (expired, or the run never finished)`
        );
      }
      const text = typeof run.output === 'string' ? run.output : JSON.stringify(run.output ?? null);
      return {
        mediaType: typeof run.output === 'string' ? 'text/plain' : 'application/json',
        text,
        hash: contentHash(text),
        size: text.length,
        private: Boolean(run.private),
        label: `${run.skill} · ${run.key}`,
      };
    },
  };
}

/** A run's children counted per batch, oldest batch first. */
export async function batchStatuses(
  children: readonly HeadlessRun[],
  skills: HeadlessSkillSource
): Promise<BatchStatus[]> {
  const byBatch = new Map<string, HeadlessRun[]>();
  for (const child of children) {
    const batch = child.batchId ?? child.id;
    byBatch.set(batch, [...(byBatch.get(batch) ?? []), child]);
  }
  const statuses: BatchStatus[] = [];
  for (const [batchId, runs] of byBatch) {
    const skillName = runs[0]!.skill;
    const skill = await skills.get(skillName);
    const counts: Partial<Record<RunState, number>> = {};
    for (const run of runs) counts[run.state] = (counts[run.state] ?? 0) + 1;
    const outputs = runs.filter((run) => run.state === 'done').map((run) => run.output);
    statuses.push({
      batchId,
      skill: skillName,
      total: runs.length,
      counts,
      tally: skill ? tallyOutputs(skill, outputs) : {},
    });
  }
  return statuses;
}

/** A batch's counts in one line: `done 18 · failed 2`. */
export function countsLine(counts: Partial<Record<RunState, number>>): string {
  const order: RunState[] = [
    'done',
    'failed',
    'dead',
    'cancelled',
    'paused',
    'stopped',
    'running',
    'queued',
  ];
  return (
    order
      .filter((state) => counts[state])
      .map((state) => `${state} ${counts[state]}`)
      .join(' · ') || 'nothing queued'
  );
}

/** How many failed runs a report names; the rest are counted. */
export const FAILED_RUNS_NAMED = 10;
/** How much of a failed run's error a report carries. */
export const FAILED_ERROR_CHARS = 300;

/** A child that did not finish, as its parent is told of it: never its input or its answer. */
export interface FailedRun {
  key: string;
  error: string;
}

export interface BatchReport extends BatchStatus {
  results?: ListReference;
  failed?: ListReference;
  /** The first FAILED_RUNS_NAMED of the runs that did not finish, oldest first. */
  failedRuns?: FailedRun[];
  /** How many more did not finish than `failedRuns` names. */
  failedRunsMore?: number;
}

/** An error on one line, cut to FAILED_ERROR_CHARS. */
function shortError(error: string | undefined): string {
  const line = (error ?? '').replace(/\s+/g, ' ').trim() || 'no error recorded';
  return line.length > FAILED_ERROR_CHARS ? `${line.slice(0, FAILED_ERROR_CHARS - 1)}…` : line;
}

/**
 * The batches a parent has not been told about, with the lists it can queue
 * more work on. Lists are made here, so call it only when the report is sent.
 */
export async function reportBatches(
  children: readonly HeadlessRun[],
  skills: HeadlessSkillSource,
  lists: ListStore,
  rootId: string
): Promise<BatchReport[]> {
  const unreported = children.filter((child) => !child.reported);
  const reports: BatchReport[] = [];
  for (const status of await batchStatuses(unreported, skills)) {
    const runs = unreported.filter((child) => (child.batchId ?? child.id) === status.batchId);
    const done = runs.filter((run) => run.state === 'done');
    const failed = runs.filter((run) => run.state === 'failed' || run.state === 'dead');
    const isPrivate = runs.some((run) => run.private);
    const results: ListItem[] = done.map((run) => ({
      key: run.key,
      ref: { kind: SUBAGENT_OUTPUT_KIND, id: run.id },
    }));
    const retry: ListItem[] = failed.flatMap((run) => run.items);
    const named: FailedRun[] = failed
      .slice(0, FAILED_RUNS_NAMED)
      .map((run) => ({ key: run.key, error: shortError(run.error) }));
    reports.push({
      ...status,
      ...(results.length
        ? { results: await lists.create({ items: results, rootId, private: isPrivate }) }
        : {}),
      ...(retry.length
        ? { failed: await lists.create({ items: retry, rootId, private: isPrivate }) }
        : {}),
      ...(named.length ? { failedRuns: named } : {}),
      ...(failed.length > named.length ? { failedRunsMore: failed.length - named.length } : {}),
    });
  }
  return reports;
}

/** The summary as the parent reads it. */
export function formatReport(reports: readonly BatchReport[]): string {
  return reports
    .map((report) => {
      const lines = [`batch ${report.batchId} · ${report.skill}`, `  ${countsLine(report.counts)}`];
      for (const [field, values] of Object.entries(report.tally)) {
        const pairs = Object.entries(values)
          .map(([value, count]) => `${value} ${count}`)
          .join(', ');
        lines.push(`  tally: ${field} → ${pairs}`);
      }
      if (report.results) lines.push(`  results: ${JSON.stringify(report.results)}`);
      if (report.failed) lines.push(`  failed: ${JSON.stringify(report.failed)}`);
      if (report.failedRuns?.length) {
        lines.push('  failed runs:');
        for (const run of report.failedRuns) lines.push(`    ${run.key} → ${run.error}`);
        if (report.failedRunsMore) lines.push(`    and ${report.failedRunsMore} more`);
      }
      return lines.join('\n');
    })
    .join('\n\n');
}

const WAKE_HEAD =
  'Your subagents have finished. This message is from the workflow runner, not from a person.';
const WAKE_TAIL =
  'Each results list holds the answers of the subagents that finished, and each failed list holds the original inputs of those that did not. Failed runs are named by key with the error each ended on. If your instructions call for another pass (a reducer over the results, a retry of the failed), queue it now with subagents_queue. Otherwise end with a short account of what was done and what was not, naming the runs that failed.';
const CONTINUE_TAIL =
  'Subagents that were held have been released and will finish on their own. Carry on with what is left of your task; do not queue work that is already queued.';

// This repository's own sentences, so the injection screen does not mistake
// the runner's instructions to a parent for somebody else's.
authoredText.offer('headless:wake-head', WAKE_HEAD);
authoredText.offer('headless:wake-tail', WAKE_TAIL);
authoredText.offer('headless:continue-tail', CONTINUE_TAIL);

/** What wakes a parent whose children have all come to rest. */
export function wakeMessage(reports: readonly BatchReport[]): string {
  return [WAKE_HEAD, formatReport(reports), WAKE_TAIL].join('\n\n');
}

/** What a person's Continue tells a parent whose run was stopped. */
export function continueMessage(
  statuses: readonly BatchStatus[],
  reason: string | undefined
): string {
  const where = statuses.length
    ? statuses
        .map((status) => `batch ${status.batchId} · ${status.skill}: ${countsLine(status.counts)}`)
        .join('\n')
    : 'No subagents have been queued.';
  return [
    `This run was stopped${reason ? ` (${reason})` : ''} and has been continued. This message is from the workflow runner, not from a person. You have a fresh budget of steps.`,
    `Where things stand:\n${where}`,
    CONTINUE_TAIL,
  ].join('\n\n');
}

/**
 * The standing instructions of a skill run unattended: the role, the skill's
 * own instructions, and how the tool groups it holds are used. It is the
 * system prompt, so it is the same for every child of a batch.
 */
export function headlessSystemPrompt(skill: Skill, groups: readonly ToolGroup[] = []): string {
  return [
    HEADLESS_ROLE,
    ...(skill.subagentSkills?.length ? [HEADLESS_PARENT_GUIDE] : []),
    formatSkillBody(skill, groups),
  ].join('\n\n');
}

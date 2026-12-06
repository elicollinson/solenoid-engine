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
import { type ListReference, type ListStore, type ResolverRegistration } from '../references.js';
import { type Skill } from '../skills.js';
import type { ToolGroup } from '../toolGroups.js';
import type { Awaitable, BatchStatus, HeadlessRun, QueueStore, RunState } from './types.js';
export declare const SUBAGENT_OUTPUT_KIND = "subagent_output";
/** The skills headless work is defined by. Unlike a SkillStore, it answers for a disabled skill too. */
export interface HeadlessSkillSource {
    get(name: string): Awaitable<Skill | undefined>;
}
/** The resolver for a finished child's answer, as JSON text. */
export declare function subagentOutputResolver(store: QueueStore): ResolverRegistration;
/** A run's children counted per batch, oldest batch first. */
export declare function batchStatuses(children: readonly HeadlessRun[], skills: HeadlessSkillSource): Promise<BatchStatus[]>;
/** A batch's counts in one line: `done 18 · failed 2`. */
export declare function countsLine(counts: Partial<Record<RunState, number>>): string;
/** How many failed runs a report names; the rest are counted. */
export declare const FAILED_RUNS_NAMED = 10;
/** How much of a failed run's error a report carries. */
export declare const FAILED_ERROR_CHARS = 300;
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
/**
 * The batches a parent has not been told about, with the lists it can queue
 * more work on. Lists are made here, so call it only when the report is sent.
 */
export declare function reportBatches(children: readonly HeadlessRun[], skills: HeadlessSkillSource, lists: ListStore, rootId: string): Promise<BatchReport[]>;
/** The summary as the parent reads it. */
export declare function formatReport(reports: readonly BatchReport[]): string;
/** What wakes a parent whose children have all come to rest. */
export declare function wakeMessage(reports: readonly BatchReport[]): string;
/** What a person's Continue tells a parent whose run was stopped. */
export declare function continueMessage(statuses: readonly BatchStatus[], reason: string | undefined): string;
/**
 * The standing instructions of a skill run unattended: the role, the skill's
 * own instructions, and how the tool groups it holds are used. It is the
 * system prompt, so it is the same for every child of a batch.
 */
export declare function headlessSystemPrompt(skill: Skill, groups?: readonly ToolGroup[]): string;
//# sourceMappingURL=summary.d.ts.map
import { type AgentTool } from '../../core/index.js';
import { type ListStore, type ReferenceRegistry, type ScratchStore } from '../references.js';
import { type Skill } from '../skills.js';
import type { HeadlessSkillSource } from './summary.js';
import { type BatchStatus, type HeadlessRun, type QueueStore } from './types.js';
export declare const PARENT_TOOL_NAMES: readonly ["subagents_queue", "subagents_status", "subagents_cancel", "reference_create", "workflow_state_get", "workflow_state_set"];
/** The most children one call may queue. A catch-up run is a thousand; this is a typo guard. */
export declare const MAX_QUEUE_ITEMS = 5000;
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
export interface QueueRequest {
    skill: string;
    items: {
        kind: 'list';
        id: string;
    };
    params?: Record<string, unknown>;
    group?: number;
    dedupe?: 'run' | 'workflow';
}
export interface QueueResult {
    batchId: string;
    queued: number;
    skipped: number;
    rejected: Array<{
        key: string;
        reason: string;
    }>;
    rejectedCount: number;
}
/**
 * Queue one child per item (or group of items) of a list. Every item is
 * checked now rather than when its child starts: a reference that names
 * nothing, or content the child skill cannot read, is rejected with the
 * reason instead of costing a slot later.
 */
export declare function queueSubagents(context: ParentToolContext, request: QueueRequest): Promise<QueueResult>;
/** The tools of one parent run. */
export declare function parentTools(context: ParentToolContext): AgentTool[];
/** The run's unfinished children, or those of one batch. */
export declare function liveChildren(store: QueueStore, rootId: string, batchId?: string): Promise<HeadlessRun[]>;
//# sourceMappingURL=parentTools.d.ts.map
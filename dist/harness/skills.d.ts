import { z } from 'zod';
import { type AgentTool } from '../core/index.js';
import type { MediaKind } from './references.js';
import type { ToolGroup } from './toolGroups.js';
export declare const OPEN_SKILL = "open_skill";
/** Lowercase slug valid for both `open_skill` arguments and `/<name>` slash invocations. */
export declare const SKILL_NAME_RE: RegExp;
export interface Skill {
    /** Lowercase slug, e.g. `intro` or `create-skill`. */
    name: string;
    /** Human-readable title shown in UI pickers (defaults to `name`). */
    title?: string;
    /**
     * One-line summary shown in `open_skill`'s catalog and the chat `/` picker.
     * Describe both what the skill does and when it should trigger.
     */
    description: string;
    /** Full instructions loaded on demand when the skill is opened or slash-invoked. */
    instructions: string;
    /**
     * Optional tool group names to unlock alongside this skill.
     * Monotonically attenuated: groups absent from the profile are ignored.
     */
    toolGroups?: readonly string[];
    /** Whether `/<name>` slash invocation is enabled for this skill (defaults to true). */
    slashCommand?: boolean;
    /** Whether this skill is currently enabled (defaults to true). */
    enabled?: boolean;
    /** Optional origin tag (`builtin`, `user`, etc.). */
    source?: string;
    /**
     * The writes this skill may attempt when it runs unattended, as capabilities
     * (`collections.write`). A write outside this list is refused there. In a
     * conversation a person is asked about each write as always.
     */
    capabilities?: readonly string[];
    /** What the skill takes: plain parameters, and at most one field of content passed by reference. */
    inputs?: readonly SkillInputField[];
    /** What the skill answers with when it runs unattended. Without it, the answer is its text. */
    output?: readonly SkillOutputField[];
    /** Model calls per turn when it runs unattended. The only limit: there is no time limit. */
    maxSteps?: number;
    /** The skills it may queue as subagents. Empty or absent for a skill that only does its own work. */
    subagentSkills?: readonly string[];
    /** Incremented on every edit, so work queued against an older definition is not run with a newer one. */
    revision?: number;
}
export type SkillParamKind = 'text' | 'number' | 'boolean';
export type SkillParamValue = string | number | boolean;
/**
 * One input of a skill. Parameters are plain values; content is a reference.
 * The line between them is the field's declared kind, never its size: there
 * is no field that carries content inline.
 */
export type SkillInputField = {
    name: string;
    label: string;
    kind: SkillParamKind;
    required?: boolean;
    default?: SkillParamValue;
    help?: string;
} | {
    name: string;
    label: string;
    kind: 'ref';
    /** The media the skill can read. An item of another kind is refused when it is queued. */
    accepts: readonly MediaKind[];
    required?: boolean;
    /** The most items one run may be given. One by default. */
    max?: number;
    help?: string;
};
export type SkillRefField = Extract<SkillInputField, {
    kind: 'ref';
}>;
export type SkillParamField = Exclude<SkillInputField, {
    kind: 'ref';
}>;
/** One field of a skill's answer. An `enum` field is tallied for whoever queued the work. */
export type SkillOutputField = {
    name: string;
    kind: SkillParamKind;
    description?: string;
    required?: boolean;
} | {
    name: string;
    kind: 'enum';
    values: readonly string[];
    description?: string;
    required?: boolean;
};
/** Model calls per turn for a skill that names no limit of its own. */
export declare const DEFAULT_SKILL_MAX_STEPS = 25;
/** A skill's parameter fields, in order. */
export declare const skillParamFields: (skill: Skill) => SkillParamField[];
/** The field a skill takes content through, if it takes any. */
export declare const skillRefField: (skill: Skill) => SkillRefField | undefined;
/** Everything wrong with a skill's unattended fields, as sentences. Empty when it is sound. */
export declare function skillDefinitionProblems(skill: Skill): string[];
/**
 * Parameters as a skill wants them: defaults filled, `"24"` read as a number
 * and `"true"` as a boolean (a form sends strings), nothing unknown let
 * through. A blank value is an absent one.
 */
export declare function parseSkillParams(skill: Skill, raw: Readonly<Record<string, unknown>> | undefined): {
    ok: true;
    params: Record<string, SkillParamValue>;
} | {
    ok: false;
    error: string;
};
/** The schema a skill's answer must match, or undefined when its answer is its text. */
export declare function skillOutputSchema(skill: Skill): z.ZodType | undefined;
/** How often each value of each `enum` output field was answered, over `outputs`. */
export declare function tallyOutputs(skill: Skill, outputs: readonly unknown[]): Record<string, Record<string, number>>;
/** Storage-agnostic skill backing store (SQLite, filesystem, in-memory, etc.). */
export interface SkillStore {
    list(): readonly Skill[] | Promise<readonly Skill[]>;
    get(name: string): Skill | undefined | Promise<Skill | undefined>;
}
/** Parsed result of a leading `/<skill-name> [args]` slash command. */
export interface ParsedSlashSkill {
    skill: Skill;
    args: string;
}
/** Validate a skill definition and register trusted literal copy with `authoredText`. */
export declare function defineSkill(skill: Skill): Skill;
/** Simple in-memory `SkillStore` implementation for tests, static profiles, and CLI use. */
export declare class InMemorySkillStore implements SkillStore {
    private readonly byName;
    constructor(skills?: readonly Skill[]);
    set(skill: Skill): void;
    delete(name: string): boolean;
    list(): readonly Skill[];
    get(name: string): Skill | undefined;
}
/** Extract the raw leading `/<slug>` token and trailing args, if any. */
export declare function extractSlashCommand(text: string): {
    name: string;
    args: string;
} | null;
/** Match a leading `/<slug>` command against an explicit list of skills. */
export declare function parseSlashSkill(text: string, skills: readonly Skill[]): ParsedSlashSkill | null;
/** Collect initial enabled skills synchronously from static skills and/or a sync SkillStore. */
export declare function collectInitialSkills(skills?: readonly Skill[], store?: SkillStore): Skill[];
/** Shared runtime skill cache bridging async `SkillStore` reads with sync `Unlocks.unlocked`. */
export declare class SkillCatalogRuntime {
    private readonly store?;
    private readonly cache;
    constructor(initialSkills: readonly Skill[], store?: SkillStore | undefined);
    /** Synchronously return all currently known enabled skills. */
    snapshot(): Skill[];
    /** Synchronously look up a cached (or sync-store) enabled skill. */
    getSync(name: string): Skill | undefined;
    /** Resolve an enabled skill by name, querying the live `SkillStore` when present. */
    get(name: string): Promise<Skill | undefined>;
    /** Resolve all currently enabled skills from the live `SkillStore` or cache. */
    list(): Promise<readonly Skill[]>;
    /** Parse and resolve a `/<name> [args]` slash command against live enabled skills. */
    resolveSlash(text: string): Promise<ParsedSlashSkill | null>;
}
/** Format a skill's instructions plus briefings for any allowed tool groups it unlocked. */
export declare function formatSkillBody(skill: Skill, allowedGroups?: readonly ToolGroup[], offered?: ReadonlyMap<string, AgentTool>): string;
/**
 * Format ephemeral `turnContext` injected when the operator directly invokes
 * `/<skill-name> [args]` in chat, avoiding an extra model round-trip.
 */
export declare function formatSkillInvocationContext(skill: Skill, args: string, allowedGroups?: readonly ToolGroup[]): string;
/**
 * Build the `open_skill` internal tool for progressive disclosure of skills.
 *
 * Returns `undefined` when neither static skills nor a dynamic `SkillStore` are configured.
 * Tool group unlocking is strictly bounded to `profileToolGroups` (which have already
 * passed through `readOnly` and `exclude` filtering in `resolveProfileTools`).
 */
export declare function skillOpener(runtime: SkillCatalogRuntime, profileToolGroups?: readonly ToolGroup[], hasDynamicStore?: boolean): AgentTool | undefined;
//# sourceMappingURL=skills.d.ts.map
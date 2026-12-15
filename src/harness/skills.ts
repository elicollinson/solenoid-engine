/**
 * Skills
 *
 * Reusable playbooks an agent loads on demand — either autonomously by calling
 * `open_skill` when a user's request matches a skill's description, or directly
 * via `/<skill-name> [args]` slash invocation in chat.
 *
 * Mirrors `./toolGroups.ts` deliberately:
 * - Only each enabled skill's one-line `name: description` sits in the starting
 *   tool description, keeping the static system prompt / KV-cache prefix small.
 * - Full instructions load only when opened or slash-invoked.
 * - A skill may name `toolGroups` it pairs with; those unlock automatically on
 *   open or slash invocation, strictly attenuated to groups already present on
 *   the session profile (never escalating past `readOnly` or `exclude`).
 * - Storage is decoupled via `SkillStore` so host apps can back skills with
 *   SQLite, files, or in-memory fixtures while sharing the exact engine runtime.
 *
 * A skill is also the one definition of an unattended task (./headless/): the
 * same record says what tools it holds, which writes it may attempt, what it
 * takes and what it answers with. Those fields are declarations. None of them
 * grants anything: whether a declared write may run is a person's decision.
 */
import { authoredText } from '@elicollinson/solenoid-security';
import { z } from 'zod';
import {
  type AgentTool,
  type ChatMessage,
  type Unlocks,
  defineTool,
  toolName,
} from '../core/index.js';
import type { MediaKind } from './references.js';
import type { ToolGroup } from './toolGroups.js';

export const OPEN_SKILL = 'open_skill';

/** Lowercase slug valid for both `open_skill` arguments and `/<name>` slash invocations. */
export const SKILL_NAME_RE = /^[a-z][a-z0-9_-]*$/;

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
export type SkillInputField =
  | {
      name: string;
      label: string;
      kind: SkillParamKind;
      required?: boolean;
      default?: SkillParamValue;
      help?: string;
    }
  | {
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

export type SkillRefField = Extract<SkillInputField, { kind: 'ref' }>;
export type SkillParamField = Exclude<SkillInputField, { kind: 'ref' }>;

/** One field of a skill's answer. An `enum` field is tallied for whoever queued the work. */
export type SkillOutputField =
  | { name: string; kind: SkillParamKind; description?: string; required?: boolean }
  | {
      name: string;
      kind: 'enum';
      values: readonly string[];
      description?: string;
      required?: boolean;
    };

const FIELD_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_]*$/;
const CAPABILITY_RE = /^[a-z][a-z0-9-]*\.write$/;
/** Model calls per turn for a skill that names no limit of its own. */
export const DEFAULT_SKILL_MAX_STEPS = 25;

/** A skill's parameter fields, in order. */
export const skillParamFields = (skill: Skill): SkillParamField[] =>
  (skill.inputs ?? []).filter((field): field is SkillParamField => field.kind !== 'ref');

/** The field a skill takes content through, if it takes any. */
export const skillRefField = (skill: Skill): SkillRefField | undefined =>
  (skill.inputs ?? []).find((field): field is SkillRefField => field.kind === 'ref');

/** Everything wrong with a skill's unattended fields, as sentences. Empty when it is sound. */
export function skillDefinitionProblems(skill: Skill): string[] {
  const problems: string[] = [];
  const names = new Set<string>();
  for (const field of skill.inputs ?? []) {
    if (!FIELD_NAME_RE.test(field.name)) problems.push(`Input "${field.name}" is not a valid name`);
    if (names.has(field.name)) problems.push(`Input "${field.name}" is declared twice`);
    names.add(field.name);
    if (field.kind === 'ref') {
      if (!field.accepts.length) problems.push(`Input "${field.name}" accepts no media`);
      if (field.max !== undefined && (!Number.isInteger(field.max) || field.max < 1)) {
        problems.push(`Input "${field.name}" has an invalid max`);
      }
    }
  }
  if ((skill.inputs ?? []).filter((field) => field.kind === 'ref').length > 1) {
    problems.push('A skill takes content through at most one input');
  }
  const outputs = new Set<string>();
  for (const field of skill.output ?? []) {
    if (!FIELD_NAME_RE.test(field.name))
      problems.push(`Output "${field.name}" is not a valid name`);
    if (outputs.has(field.name)) problems.push(`Output "${field.name}" is declared twice`);
    outputs.add(field.name);
    if (field.kind === 'enum' && !field.values.length) {
      problems.push(`Output "${field.name}" is an enum with no values`);
    }
  }
  for (const capability of skill.capabilities ?? []) {
    if (!CAPABILITY_RE.test(capability)) {
      problems.push(`Capability "${capability}" is not of the form <family>.write`);
    }
  }
  if (skill.maxSteps !== undefined && (!Number.isInteger(skill.maxSteps) || skill.maxSteps < 1)) {
    problems.push('maxSteps must be a positive whole number');
  }
  for (const name of skill.subagentSkills ?? []) {
    if (!SKILL_NAME_RE.test(name))
      problems.push(`Subagent skill "${name}" is not a valid skill name`);
    if (name === skill.name) problems.push('A skill cannot queue itself');
  }
  return problems;
}

/**
 * Parameters as a skill wants them: defaults filled, `"24"` read as a number
 * and `"true"` as a boolean (a form sends strings), nothing unknown let
 * through. A blank value is an absent one.
 */
export function parseSkillParams(
  skill: Skill,
  raw: Readonly<Record<string, unknown>> | undefined
): { ok: true; params: Record<string, SkillParamValue> } | { ok: false; error: string } {
  const fields = skillParamFields(skill);
  const known = new Set(fields.map((field) => field.name));
  const given = raw ?? {};
  const unknown = Object.keys(given).filter((name) => !known.has(name));
  if (unknown.length) {
    return {
      ok: false,
      error: `"${skill.name}" takes no parameter called ${unknown.join(', ')}; it takes ${[...known].join(', ') || 'none'}`,
    };
  }
  const params: Record<string, SkillParamValue> = {};
  for (const field of fields) {
    // Own values only: a field may be named like an object's own members (`toString`).
    const value = Object.hasOwn(given, field.name) ? given[field.name] : undefined;
    const blank = value === undefined || value === null || value === '';
    if (blank) {
      if (field.default !== undefined) params[field.name] = field.default;
      else if (field.required) return { ok: false, error: `"${field.name}" is required` };
      continue;
    }
    if (field.kind === 'text') {
      if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
        return { ok: false, error: `"${field.name}" must be text` };
      }
      params[field.name] = String(value);
    } else if (field.kind === 'number') {
      const number = typeof value === 'number' ? value : Number(String(value).trim());
      if (!Number.isFinite(number)) return { ok: false, error: `"${field.name}" must be a number` };
      params[field.name] = number;
    } else {
      const text = String(value).trim().toLowerCase();
      if (typeof value !== 'boolean' && text !== 'true' && text !== 'false') {
        return { ok: false, error: `"${field.name}" must be true or false` };
      }
      params[field.name] = typeof value === 'boolean' ? value : text === 'true';
    }
  }
  return { ok: true, params };
}

/** The schema a skill's answer must match, or undefined when its answer is its text. */
export function skillOutputSchema(skill: Skill): z.ZodType | undefined {
  if (!skill.output?.length) return undefined;
  const shape: Record<string, z.ZodType> = {};
  for (const field of skill.output) {
    let type: z.ZodType =
      field.kind === 'enum'
        ? z.enum(field.values as [string, ...string[]])
        : field.kind === 'number'
          ? z.number()
          : field.kind === 'boolean'
            ? z.boolean()
            : z.string();
    if (field.description) type = type.describe(field.description);
    shape[field.name] = field.required === false ? type.optional() : type;
  }
  return z.object(shape);
}

/** How often each value of each `enum` output field was answered, over `outputs`. */
export function tallyOutputs(
  skill: Skill,
  outputs: readonly unknown[]
): Record<string, Record<string, number>> {
  const tally: Record<string, Record<string, number>> = {};
  for (const field of skill.output ?? []) {
    if (field.kind !== 'enum') continue;
    // A Map, so a value named like an object's own members (`constructor`) counts from nothing.
    const counts = new Map<string, number>();
    for (const output of outputs) {
      const value = (output as Record<string, unknown> | null)?.[field.name];
      if (typeof value === 'string') counts.set(value, (counts.get(value) ?? 0) + 1);
    }
    if (counts.size) tally[field.name] = Object.fromEntries(counts);
  }
  return tally;
}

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
export function defineSkill(skill: Skill): Skill {
  if (!SKILL_NAME_RE.test(skill.name)) {
    throw new Error(
      `Skill "${skill.name}" must start with a lowercase letter and use only a-z, 0-9, _ or -`
    );
  }
  if (!skill.description.trim()) {
    throw new Error(`Skill "${skill.name}" must have a non-empty description`);
  }
  if (!skill.instructions.trim()) {
    throw new Error(`Skill "${skill.name}" must have non-empty instructions`);
  }
  const problems = skillDefinitionProblems(skill);
  if (problems.length) throw new Error(`Skill "${skill.name}": ${problems.join('; ')}`);
  authoredText.offer(`skill:${skill.name}:description`, skill.description);
  authoredText.offer(`skill:${skill.name}:instructions`, skill.instructions);
  return skill;
}

/** Simple in-memory `SkillStore` implementation for tests, static profiles, and CLI use. */
export class InMemorySkillStore implements SkillStore {
  private readonly byName = new Map<string, Skill>();

  constructor(skills: readonly Skill[] = []) {
    for (const skill of skills) {
      this.set(skill);
    }
  }

  set(skill: Skill): void {
    if (!SKILL_NAME_RE.test(skill.name)) {
      throw new Error(
        `Skill "${skill.name}" must start with a lowercase letter and use only a-z, 0-9, _ or -`
      );
    }
    this.byName.set(skill.name, skill);
  }

  delete(name: string): boolean {
    return this.byName.delete(name);
  }

  list(): readonly Skill[] {
    return [...this.byName.values()].filter((s) => s.enabled !== false);
  }

  get(name: string): Skill | undefined {
    const found = this.byName.get(name);
    return found && found.enabled !== false ? found : undefined;
  }
}

/** Extract the raw leading `/<slug>` token and trailing args, if any. */
export function extractSlashCommand(text: string): { name: string; args: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const match = /^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  if (!SKILL_NAME_RE.test(name)) return null;
  return { name, args: (match[2] ?? '').trim() };
}

/** Match a leading `/<slug>` command against an explicit list of skills. */
export function parseSlashSkill(text: string, skills: readonly Skill[]): ParsedSlashSkill | null {
  const parsed = extractSlashCommand(text);
  if (!parsed) return null;
  const skill = skills.find(
    (s) => s.name === parsed.name && s.enabled !== false && s.slashCommand !== false
  );
  if (!skill) return null;
  return { skill, args: parsed.args };
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return Boolean(value && typeof value === 'object' && 'then' in value);
}

/** Collect initial enabled skills synchronously from static skills and/or a sync SkillStore. */
export function collectInitialSkills(skills?: readonly Skill[], store?: SkillStore): Skill[] {
  const byName = new Map<string, Skill>();
  if (store) {
    const listed = store.list();
    if (!isPromiseLike(listed)) {
      for (const skill of listed) {
        if (skill.enabled !== false) byName.set(skill.name, skill);
      }
    }
  }
  for (const skill of skills ?? []) {
    if (skill.enabled !== false) byName.set(skill.name, skill);
  }
  return [...byName.values()];
}

/** Shared runtime skill cache bridging async `SkillStore` reads with sync `Unlocks.unlocked`. */
export class SkillCatalogRuntime {
  private readonly cache = new Map<string, Skill>();

  constructor(
    initialSkills: readonly Skill[],
    private readonly store?: SkillStore
  ) {
    for (const skill of initialSkills) {
      if (skill.enabled !== false) this.cache.set(skill.name, skill);
    }
  }

  /** Synchronously return all currently known enabled skills. */
  snapshot(): Skill[] {
    return [...this.cache.values()].filter((s) => s.enabled !== false);
  }

  /** Synchronously look up a cached (or sync-store) enabled skill. */
  getSync(name: string): Skill | undefined {
    if (this.store) {
      const live = this.store.get(name);
      if (!isPromiseLike(live)) {
        if (live && live.enabled !== false) {
          this.cache.set(live.name, live);
          return live;
        }
        // If store explicitly lacks or disabled it, drop stale cache unless statically added.
        if (live === undefined) this.cache.delete(name);
        return undefined;
      }
    }
    const cached = this.cache.get(name);
    return cached && cached.enabled !== false ? cached : undefined;
  }

  /** Resolve an enabled skill by name, querying the live `SkillStore` when present. */
  async get(name: string): Promise<Skill | undefined> {
    if (this.store) {
      const live = await this.store.get(name);
      if (live && live.enabled !== false) {
        this.cache.set(live.name, live);
        return live;
      }
      this.cache.delete(name);
      return undefined;
    }
    const cached = this.cache.get(name);
    return cached && cached.enabled !== false ? cached : undefined;
  }

  /** Resolve all currently enabled skills from the live `SkillStore` or cache. */
  async list(): Promise<readonly Skill[]> {
    if (this.store) {
      const listed = await this.store.list();
      const enabled = listed.filter((s) => s.enabled !== false);
      for (const skill of enabled) {
        this.cache.set(skill.name, skill);
      }
      return enabled;
    }
    return this.snapshot();
  }

  /** Parse and resolve a `/<name> [args]` slash command against live enabled skills. */
  async resolveSlash(text: string): Promise<ParsedSlashSkill | null> {
    const parsed = extractSlashCommand(text);
    if (!parsed) return null;
    const skill = await this.get(parsed.name);
    if (!skill || skill.enabled === false || skill.slashCommand === false) return null;
    return { skill, args: parsed.args };
  }
}

function groupBriefingText(group: ToolGroup, offered?: ReadonlyMap<string, AgentTool>): string {
  const added: AgentTool[] = [];
  const had: AgentTool[] = [];
  for (const tool of group.tools) {
    if (offered?.has(toolName(tool))) had.push(tool);
    else added.push(tool);
  }
  const parts = [`## Tool group: ${group.name}\n${group.briefing}`];
  if (added.length) {
    const lines = added.map(
      (tool) => `- ${toolName(tool)}: ${tool.definition.function.description.split('\n')[0]}`
    );
    parts.push(`Tools now available:\n${lines.join('\n')}`);
  }
  if (had.length) {
    parts.push(`Already available: ${had.map(toolName).join(', ')}.`);
  }
  return parts.join('\n\n');
}

/** Format a skill's instructions plus briefings for any allowed tool groups it unlocked. */
export function formatSkillBody(
  skill: Skill,
  allowedGroups: readonly ToolGroup[] = [],
  offered?: ReadonlyMap<string, AgentTool>
): string {
  const header = `# Skill: ${skill.title ?? skill.name} (${skill.name})`;
  const sections = [header, skill.instructions.trim()];
  if (allowedGroups.length) {
    sections.push(...allowedGroups.map((g) => groupBriefingText(g, offered)));
  }
  return sections.join('\n\n');
}

/**
 * Format ephemeral `turnContext` injected when the operator directly invokes
 * `/<skill-name> [args]` in chat, avoiding an extra model round-trip.
 */
export function formatSkillInvocationContext(
  skill: Skill,
  args: string,
  allowedGroups: readonly ToolGroup[] = []
): string {
  const intro = args
    ? `The user explicitly invoked the "${skill.name}" skill with request: ${args}`
    : `The user explicitly invoked the "${skill.name}" skill.`;
  return [
    `${intro} Follow these skill instructions directly for this turn.`,
    formatSkillBody(skill, allowedGroups),
  ].join('\n\n');
}

/**
 * Which skills have already been opened via `open_skill` or `/<name>` in `messages`.
 *
 * `slash: false` leaves out the `/<name>` lines. A skill opened that way has
 * its tools for the rest of the conversation, but its instructions went with
 * the one turn and are not in the transcript.
 */
function openedSkillNames(
  messages: readonly ChatMessage[],
  runtime: SkillCatalogRuntime,
  { slash = true }: { slash?: boolean } = {}
): string[] {
  const answered = new Set(messages.map((m) => m.toolCallId));
  const seen = new Set<string>();

  for (const msg of messages) {
    if (slash && msg.role === 'user' && typeof msg.content === 'string') {
      const parsed = extractSlashCommand(msg.content);
      if (parsed) {
        const skill = runtime.getSync(parsed.name);
        if (skill && skill.slashCommand !== false) {
          seen.add(skill.name);
        }
      }
    }
    for (const call of msg.toolCalls ?? []) {
      if (call.name !== OPEN_SKILL || !answered.has(call.id)) continue;
      const requested = (call.arguments as { skill?: unknown } | null)?.skill;
      if (typeof requested === 'string' && requested.trim()) {
        seen.add(requested.trim().toLowerCase());
      }
    }
  }
  return [...seen];
}

function allowedGroupsForSkill(
  skill: Skill,
  groupsByName: ReadonlyMap<string, ToolGroup>
): ToolGroup[] {
  if (!skill.toolGroups?.length) return [];
  const out: ToolGroup[] = [];
  const seen = new Set<string>();
  for (const name of skill.toolGroups) {
    if (seen.has(name)) continue;
    const group = groupsByName.get(name);
    if (group) {
      seen.add(name);
      out.push(group);
    }
  }
  return out;
}

/**
 * Build the `open_skill` internal tool for progressive disclosure of skills.
 *
 * Returns `undefined` when neither static skills nor a dynamic `SkillStore` are configured.
 * Tool group unlocking is strictly bounded to `profileToolGroups` (which have already
 * passed through `readOnly` and `exclude` filtering in `resolveProfileTools`).
 */
export function skillOpener(
  runtime: SkillCatalogRuntime,
  profileToolGroups: readonly ToolGroup[] = [],
  hasDynamicStore = false
): AgentTool | undefined {
  const initial = runtime.snapshot();
  if (!initial.length && !hasDynamicStore) return undefined;

  const groupsByName = new Map(profileToolGroups.map((g) => [g.name, g]));
  const catalogLines = initial.length
    ? initial.map((s) => `- ${s.name}: ${s.description}`).join('\n')
    : '(skills loaded dynamically from store)';

  const opener = defineTool({
    name: OPEN_SKILL,
    description: `Load a reusable skill playbook when the user's request matches its description. Its instructions (and any permitted paired tool groups) become active immediately. Skills:\n${catalogLines}`,
    kind: 'internal',
    schema: z.object({
      skill: z.string().min(1).describe('The slug name of the skill to load'),
    }),
    execute: async ({ skill: rawName }, { offered, messages }) => {
      const name = rawName.trim().toLowerCase();
      const skill = await runtime.get(name);
      if (!skill) {
        const available = await runtime.list();
        const namesList = available.map((s) => s.name).join(', ') || '(none)';
        return `Unknown or disabled skill "${rawName}". Available skills: ${namesList}.`;
      }

      // Whether the transcript already holds these instructions. A `/<name>`
      // line does not: answering "already loaded" to it would leave the model
      // on a later turn with the skill's tools and none of its instructions.
      const alreadyOpened = openedSkillNames(messages, runtime, { slash: false }).includes(
        skill.name
      );
      const pairedGroups = allowedGroupsForSkill(skill, groupsByName);
      if (alreadyOpened) {
        const toolSummary = pairedGroups.length
          ? ` Its paired tool groups (${pairedGroups.map((g) => g.name).join(', ')}) are already available.`
          : '';
        return `The "${skill.name}" skill is already loaded in this conversation.${toolSummary}`;
      }

      return formatSkillBody(skill, pairedGroups, offered);
    },
  });

  if (!profileToolGroups.length) return opener;

  const unlocks: Unlocks = {
    tools: profileToolGroups.flatMap((g) => g.tools),
    unlocked: (messages) => {
      const unlockedTools: AgentTool[] = [];
      const seenTools = new Set<AgentTool>();
      for (const skillName of openedSkillNames(messages, runtime)) {
        const skill = runtime.getSync(skillName);
        if (!skill) continue;
        for (const group of allowedGroupsForSkill(skill, groupsByName)) {
          for (const tool of group.tools) {
            if (!seenTools.has(tool)) {
              seenTools.add(tool);
              unlockedTools.push(tool);
            }
          }
        }
      }
      return unlockedTools;
    },
  };

  return { ...opener, unlocks } as AgentTool;
}

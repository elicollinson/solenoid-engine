/**
 * Subagent attenuation
 *
 * Which of its parent's tools a child is given. A child gets the parent's
 * tools, or the ones named at spawn, and never more:
 *
 *   - only tools the parent holds or could open from one of its groups;
 *   - never the subagent tools or the parent's own group opener, so depth
 *     stays at one;
 *   - no write tool when the child, or its parent, is read-only;
 *   - groups only as subsets of the parent's groups, without any tool it
 *     could not be given by name.
 *
 * Pure, and generic over the tool, so it can be proved (VERIFICATION.md).
 * SubagentManager.spawn throws the refusal and builds the child's opener
 * from the groups granted.
 */

//@ option dafny-library local

/** What attenuation reads of a tool. AgentTool is one. */
export interface Grantable {
  definition: GrantableDefinition;
  kind: string;
}

export interface GrantableDefinition {
  function: GrantableFunction;
}

export interface GrantableFunction {
  name: string;
}

/** What attenuation reads of a group. ToolGroup is one. */
export interface GrantableGroup {
  name: string;
  tools: readonly Grantable[];
}

/** The tool that opens a session's tool groups; toolGroups.ts re-exports it. */
export const OPEN_TOOL_GROUP = 'open_tool_group';

/** Subagent management tools that can never be granted to a child (depth stays strictly 1). */
export const SUBAGENT_TOOL_NAMES: readonly string[] = [
  'spawn_subagent',
  'subagent_summary',
  'read_subagent_transcript',
  'message_subagent',
  'cancel_subagent',
];

/** What a spawn asks for. */
export interface ChildScope {
  /** Tool names, held or in one of the parent's groups. */
  tools?: string[];
  /** The parent's group names. */
  groups?: string[];
}

/** One of the parent's groups, as the child may open it: only these of its tools. */
export interface ScopedGroup {
  group: GrantableGroup;
  tools: Grantable[];
}

export type Grant =
  | { kind: 'granted'; tools: Grantable[]; groups: ScopedGroup[] }
  | { kind: 'refused'; error: string };

/** A grant, typed as the caller's own tools and groups. */
export type ChildGrant<T extends Grantable, G extends GrantableGroup> =
  | { kind: 'granted'; tools: T[]; groups: { group: G; tools: T[] }[] }
  | { kind: 'refused'; error: string };

/** A tool a child may ever be given: not a subagent tool, not an opener. */
export function grantable(name: string): boolean {
  //@ verify
  return name !== OPEN_TOOL_GROUP && !SUBAGENT_TOOL_NAMES.includes(name);
}

/** The tools of `tools` a child may use: all, or the non-writes when read-only. */
export function usable(tools: readonly Grantable[], readOnly: boolean): Grantable[] {
  //@ verify
  return readOnly ? tools.filter((t) => t.kind !== 'write') : [...tools];
}

/** The tools of a group a child may be given: its grantable tools, usable as above. */
export function groupTools(tools: readonly Grantable[], readOnly: boolean): Grantable[] {
  //@ verify
  return usable(
    tools.filter((t) => grantable(t.definition.function.name)),
    readOnly
  );
}

/** For a refusal: the tools a child could be given, by name. Wording only, not proved. */
//@ extern
function offerable(resolvable: Map<string, Grantable>, readOnly: boolean): string {
  return [...resolvable.values()]
    .filter((t) => !readOnly || t.kind !== 'write')
    .map((t) => t.definition.function.name)
    .join(', ');
}

/** For a refusal: a map's keys. Wording only, not proved. */
//@ extern
function keyList(map: Map<string, GrantableGroup>): string {
  return [...map.keys()].join(', ');
}

/**
 * The tools and groups a child is given, from its parent's held tools and
 * groups, or why it cannot have what it asked for.
 */
export function grantChildTools<T extends Grantable, G extends GrantableGroup>(
  parentTools: readonly T[],
  parentGroups: readonly G[],
  readOnly: boolean,
  scope: ChildScope
): ChildGrant<T, G> {
  // Sound: everything grant() gives back is drawn from what it was given
  // (proved, VERIFICATION.md), so it is the caller's own T and G.
  return grant(parentTools, parentGroups, readOnly, scope) as ChildGrant<T, G>;
}

export function grant(
  parentTools: readonly Grantable[],
  parentGroups: readonly GrantableGroup[],
  readOnly: boolean,
  scope: ChildScope
): Grant {
  //@ verify
  const parentHeld = parentTools.filter((t) => grantable(t.definition.function.name));

  if (scope.tools === undefined && scope.groups === undefined) {
    const held = usable(parentHeld, readOnly);
    const all: ScopedGroup[] = [];
    for (const group of parentGroups) {
      const tools = groupTools(group.tools, readOnly);
      if (tools.length > 0) all.push({ group, tools });
    }
    return { kind: 'granted', tools: held, groups: all };
  }

  const resolvable = new Map<string, Grantable>();
  for (const tool of parentHeld) {
    resolvable.set(tool.definition.function.name, tool);
  }
  for (const group of parentGroups) {
    for (const tool of group.tools) {
      const n = tool.definition.function.name;
      if (grantable(n) && !resolvable.has(n)) {
        resolvable.set(n, tool);
      }
    }
  }

  const requestedTools: Grantable[] = [];
  if (scope.tools !== undefined) {
    const unknown = scope.tools.filter((n) => !resolvable.has(n));
    if (unknown.length > 0) {
      return {
        kind: 'refused',
        error: `Unknown tools ${unknown.join(', ')}; a subagent can have: ${offerable(resolvable, readOnly)}`,
      };
    }
    // Each name once, in the order first asked for.
    const asked: string[] = [];
    for (const n of scope.tools) {
      if (asked.includes(n)) continue;
      asked.push(n);
      const tool = resolvable.get(n);
      if (tool !== undefined) requestedTools.push(tool);
    }
    if (readOnly) {
      const writes = requestedTools.filter((t) => t.kind === 'write');
      if (writes.length > 0) {
        const names = writes.map((t) => t.definition.function.name);
        return {
          kind: 'refused',
          error: `Cannot grant write tools ${names.join(', ')} to a read-only subagent`,
        };
      }
    }
  }

  const groups: ScopedGroup[] = [];
  if (scope.groups !== undefined) {
    const groupByName = new Map<string, GrantableGroup>();
    for (const group of parentGroups) groupByName.set(group.name, group);
    const unknownGroups = scope.groups.filter((g) => !groupByName.has(g));
    if (unknownGroups.length > 0) {
      return {
        kind: 'refused',
        error: `Unknown tool groups ${unknownGroups.join(', ')}; available groups: ${keyList(groupByName)}`,
      };
    }
    const opened: string[] = [];
    for (const groupName of scope.groups) {
      if (opened.includes(groupName)) continue;
      opened.push(groupName);
      const group = groupByName.get(groupName);
      if (group === undefined) continue;
      const tools = groupTools(group.tools, readOnly);
      if (tools.length === 0) {
        // Only tools no child may have: say so. Otherwise, as before the hardening.
        const why =
          group.tools.length > 0 && groupTools(group.tools, false).length === 0
            ? 'a subagent can be given'
            : 'available for a read-only subagent';
        return { kind: 'refused', error: `Tool group "${groupName}" has no tools ${why}` };
      }
      groups.push({ group, tools });
    }
  }

  return { kind: 'granted', tools: requestedTools, groups };
}

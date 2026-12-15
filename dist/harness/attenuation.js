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
/** The tool that opens a session's tool groups; toolGroups.ts re-exports it. */
export const OPEN_TOOL_GROUP = 'open_tool_group';
/** Subagent management tools that can never be granted to a child (depth stays strictly 1). */
export const SUBAGENT_TOOL_NAMES = [
    'spawn_subagent',
    'subagent_summary',
    'read_subagent_transcript',
    'message_subagent',
    'cancel_subagent',
];
/** A tool a child may ever be given: not a subagent tool, not an opener. */
export function grantable(name) {
    //@ verify
    return name !== OPEN_TOOL_GROUP && !SUBAGENT_TOOL_NAMES.includes(name);
}
/** The tools of `tools` a child may use: all, or the non-writes when read-only. */
export function usable(tools, readOnly) {
    //@ verify
    return readOnly ? tools.filter((t) => t.kind !== 'write') : [...tools];
}
/** The tools of a group a child may be given: its grantable tools, usable as above. */
export function groupTools(tools, readOnly) {
    //@ verify
    return usable(tools.filter((t) => grantable(t.definition.function.name)), readOnly);
}
/** For a refusal: the tools a child could be given, by name. Wording only, not proved. */
//@ extern
function offerable(resolvable, readOnly) {
    return [...resolvable.values()]
        .filter((t) => !readOnly || t.kind !== 'write')
        .map((t) => t.definition.function.name)
        .join(', ');
}
/** For a refusal: a map's keys. Wording only, not proved. */
//@ extern
function keyList(map) {
    return [...map.keys()].join(', ');
}
/**
 * The tools and groups a child is given, from its parent's held tools and
 * groups, or why it cannot have what it asked for.
 */
export function grantChildTools(parentTools, parentGroups, readOnly, scope) {
    // Sound: everything grant() gives back is drawn from what it was given
    // (proved, VERIFICATION.md), so it is the caller's own T and G.
    return grant(parentTools, parentGroups, readOnly, scope);
}
export function grant(parentTools, parentGroups, readOnly, scope) {
    //@ verify
    const parentHeld = parentTools.filter((t) => grantable(t.definition.function.name));
    if (scope.tools === undefined && scope.groups === undefined) {
        const held = usable(parentHeld, readOnly);
        const all = [];
        for (const group of parentGroups) {
            const tools = groupTools(group.tools, readOnly);
            if (tools.length > 0)
                all.push({ group, tools });
        }
        return { kind: 'granted', tools: held, groups: all };
    }
    const resolvable = new Map();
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
    const requestedTools = [];
    if (scope.tools !== undefined) {
        const unknown = scope.tools.filter((n) => !resolvable.has(n));
        if (unknown.length > 0) {
            return {
                kind: 'refused',
                error: `Unknown tools ${unknown.join(', ')}; a subagent can have: ${offerable(resolvable, readOnly)}`,
            };
        }
        // Each name once, in the order first asked for.
        const asked = [];
        for (const n of scope.tools) {
            if (asked.includes(n))
                continue;
            asked.push(n);
            const tool = resolvable.get(n);
            if (tool !== undefined)
                requestedTools.push(tool);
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
    const groups = [];
    if (scope.groups !== undefined) {
        const groupByName = new Map();
        for (const group of parentGroups)
            groupByName.set(group.name, group);
        const unknownGroups = scope.groups.filter((g) => !groupByName.has(g));
        if (unknownGroups.length > 0) {
            return {
                kind: 'refused',
                error: `Unknown tool groups ${unknownGroups.join(', ')}; available groups: ${keyList(groupByName)}`,
            };
        }
        const opened = [];
        for (const groupName of scope.groups) {
            if (opened.includes(groupName))
                continue;
            opened.push(groupName);
            const group = groupByName.get(groupName);
            if (group === undefined)
                continue;
            const tools = groupTools(group.tools, readOnly);
            if (tools.length === 0) {
                // Only tools no child may have: say so. Otherwise, as before the hardening.
                const why = group.tools.length > 0 && groupTools(group.tools, false).length === 0
                    ? 'a subagent can be given'
                    : 'available for a read-only subagent';
                return { kind: 'refused', error: `Tool group "${groupName}" has no tools ${why}` };
            }
            groups.push({ group, tools });
        }
    }
    return { kind: 'granted', tools: requestedTools, groups };
}
//# sourceMappingURL=attenuation.js.map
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
export declare const OPEN_TOOL_GROUP = "open_tool_group";
/** Subagent management tools that can never be granted to a child (depth stays strictly 1). */
export declare const SUBAGENT_TOOL_NAMES: readonly string[];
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
export type Grant = {
    kind: 'granted';
    tools: Grantable[];
    groups: ScopedGroup[];
} | {
    kind: 'refused';
    error: string;
};
/** A grant, typed as the caller's own tools and groups. */
export type ChildGrant<T extends Grantable, G extends GrantableGroup> = {
    kind: 'granted';
    tools: T[];
    groups: {
        group: G;
        tools: T[];
    }[];
} | {
    kind: 'refused';
    error: string;
};
/** A tool a child may ever be given: not a subagent tool, not an opener. */
export declare function grantable(name: string): boolean;
/** The tools of `tools` a child may use: all, or the non-writes when read-only. */
export declare function usable(tools: readonly Grantable[], readOnly: boolean): Grantable[];
/** The tools of a group a child may be given: its grantable tools, usable as above. */
export declare function groupTools(tools: readonly Grantable[], readOnly: boolean): Grantable[];
/**
 * The tools and groups a child is given, from its parent's held tools and
 * groups, or why it cannot have what it asked for.
 */
export declare function grantChildTools<T extends Grantable, G extends GrantableGroup>(parentTools: readonly T[], parentGroups: readonly G[], readOnly: boolean, scope: ChildScope): ChildGrant<T, G>;
export declare function grant(parentTools: readonly Grantable[], parentGroups: readonly GrantableGroup[], readOnly: boolean, scope: ChildScope): Grant;
//# sourceMappingURL=attenuation.d.ts.map
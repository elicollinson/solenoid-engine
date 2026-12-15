import { type AgentTool } from '../core/index.js';
import { OPEN_TOOL_GROUP } from './attenuation.js';
export { OPEN_TOOL_GROUP };
export interface ToolGroup {
    /** Lowercase snake_case: what the model passes to open it. */
    name: string;
    /**
     * The one line the model sees while the group is closed, and its whole
     * basis for opening it: say what the group is for, not what its tools do.
     */
    summary: string;
    /**
     * What the model reads when it opens the group: what the data is, the
     * order things happen in, what must never be done. The tool list is added
     * after it. Name acts rather than tools, so it stays true of the group.
     */
    briefing: string;
    /**
     * The tools opening the group makes callable. To share a tool between
     * groups, or with the agent's held tools, pass the same object: tools are
     * known by identity (see Agent.addTool).
     */
    tools: readonly AgentTool[];
}
/**
 * A group, declared where it is written. Its briefing is registered as
 * authored text, so the injection screen subtracts it (the summary is, as
 * part of the opener's description): only for literals of the app's own
 * code, never text with data interpolated.
 */
export declare function defineToolGroup(group: ToolGroup): ToolGroup;
/**
 * The one tool that opens any of `groups`, carrying their tools as what it
 * unlocks (AgentTool.unlocks), so the agent checks every name when it is
 * built. Undefined when there are no groups.
 */
export declare function toolGroupOpener(groups: readonly ToolGroup[]): AgentTool | undefined;
//# sourceMappingURL=toolGroups.d.ts.map
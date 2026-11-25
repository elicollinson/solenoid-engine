import { declinedMessage } from './messages.js';
/**
 * A write tool's capability: its family, then `.write`. The family runs to
 * the first `_`, or failing one to the first `-`:
 *
 *   calendar_create              → calendar.write
 *   google-calendar_create_event → google-calendar.write (an MCP tool:
 *                                  `<server>_<tool>`, so the server)
 *   notion-create-pages          → notion.write
 *
 * Solenoid-Assistant names its own tools and MCP tools the same way, so a
 * rule written for one reads the same in the other. An MCP server whose name
 * holds a `_` splits early; name servers with `-`.
 */
export function capabilityFor(tool) {
    const underscore = tool.indexOf('_');
    const cut = underscore > 0 ? underscore : tool.indexOf('-');
    return `${cut > 0 ? tool.slice(0, cut) : tool}.write`;
}
/** What one set of rules says about `tool`: its most specific key's mode, if any. */
function ruleFor(rules, tool) {
    for (const key of [tool, capabilityFor(tool), '*']) {
        if (Object.hasOwn(rules, key))
            return rules[key];
    }
    return undefined;
}
/** The person's and the agent's rules together (see the top of this file). */
export function resolvePermission(person, agent, tool) {
    const mine = ruleFor(person, tool);
    const its = ruleFor(agent, tool);
    if (mine === 'deny' || its === 'deny')
        return 'deny';
    return mine ?? its ?? 'ask';
}
/** Put standing rules in front of `ask`: allow and deny are answered here, ask goes on. */
export function withPermissions(permission, ask) {
    return (request) => {
        const mode = permission(request.tool);
        if (mode === 'allow')
            return { allow: true };
        if (mode === 'deny')
            return { allow: false, tell: declinedMessage(request.tool, 'denied') };
        return ask(request);
    };
}
//# sourceMappingURL=permissions.js.map
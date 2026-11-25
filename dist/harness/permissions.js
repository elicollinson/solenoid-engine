/**
 * Approval Rules
 *
 * Standing answers to "may this write run?", so a person is not asked the
 * same question every time. The core only asks (Agent's `approve`); what the
 * answer is belongs to whoever runs the agent. This is the harness's answer,
 * read from settings and from the profile, and put in front of every
 * session's asker (Session's `policy`).
 *
 * A rule is keyed by a tool's name (`calendar_create`), its capability
 * (`calendar.write`), or `*`, and says one of:
 *
 *   allow  it runs without asking.
 *   ask    whoever would be asked is asked: the person, an app's `approve`,
 *          or nobody (declined).
 *   deny   it never runs, and the model is told so.
 *
 * Within one set of rules the most specific key decides: tool, then
 * capability, then `*`. So `*: deny` with `calendar.write: allow` denies
 * everything but calendar writes.
 *
 * Two sets meet at every write: the person's (settings) and the agent's (the
 * profile). The agent's deny is a hard limit, and so is the person's; past
 * that the person's own rule decides, since it is their choice to be asked or
 * not, then the agent's. With no rule in either, the answer is ask.
 */
import { withPermissions as securityWithPermissions, } from '@elicollinson/solenoid-security';
import { declinedMessage } from './messages.js';
export { DEFAULT_PERMISSION_MODE, PERMISSION_MODES, capabilityFor, resolvePermission, resolveScopedPermission, } from '@elicollinson/solenoid-security';
/** Put standing rules in front of `ask`: allow and deny are answered here, ask goes on. */
export function withPermissions(permission, ask, options) {
    return securityWithPermissions(permission, ask, {
        formatDenied: (request) => declinedMessage(request.tool, 'denied'),
        ...options,
    });
}
//# sourceMappingURL=permissions.js.map
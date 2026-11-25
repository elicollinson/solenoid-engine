/**
 * What the model is told when a person says no.
 *
 * "Do not call it again" is there because without it a capable model treats
 * a refusal as a transient failure and repeats the call, putting the same
 * question back in front of the person. The last sentence says what the next
 * message may not claim: a small model otherwise answers a refused write with
 * "I'll do that", which is the one sentence that must not follow a decline.
 * (Wording carried over from Solenoid-Assistant src/agents/chat.ts.)
 */
export declare function declinedMessage(tool: string, reason: 'declined' | 'unattended' | 'denied'): string;
/** One line for a person when a model route failed and the next one takes over. */
export declare function describeRouteAdvance(route: {
    from: {
        provider: string;
    };
    to: {
        provider: string;
    };
}): string;
/** One line for a person, for any error a run can end with. */
export declare function describeRunError(error: unknown): string;
//# sourceMappingURL=messages.d.ts.map
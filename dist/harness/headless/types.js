export const RUN_STATES = [
    'queued',
    'running',
    'sleeping',
    'paused',
    'stopped',
    'done',
    'failed',
    'cancelled',
    'dead',
];
/** States a run does not leave. */
export const TERMINAL_STATES = ['done', 'failed', 'cancelled', 'dead'];
/** States in which a child may still do work, so its parent keeps sleeping. */
export const LIVE_STATES = ['queued', 'running', 'paused', 'stopped'];
/** States of a parent whose children may be claimed. */
export const OPEN_PARENT_STATES = ['queued', 'running', 'sleeping', 'paused'];
export const isTerminal = (state) => TERMINAL_STATES.includes(state);
//# sourceMappingURL=types.js.map
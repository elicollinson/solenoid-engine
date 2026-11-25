/**
 * Silent default logger for the headless engine.
 *
 * Host applications inject their own structured logger (e.g. VictoriaLogs in
 * solenoid-assistant or file loggers in Solenoid-node). Importing the engine
 * never creates directories or writes to disk.
 */
import type { AgentLogger } from '../core/agent.js';
export declare const silentLogger: AgentLogger;
export declare const agentLogger: AgentLogger;
export declare const serverLogger: AgentLogger;
//# sourceMappingURL=logger.d.ts.map
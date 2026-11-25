/**
 * Silent default logger for the headless engine.
 *
 * Host applications inject their own structured logger (e.g. VictoriaLogs in
 * solenoid-assistant or file loggers in Solenoid-node). Importing the engine
 * never creates directories or writes to disk.
 */
import type { AgentLogger } from '../core/agent.js';

export const silentLogger: AgentLogger = {
  info() {},
  warn() {},
};

export const agentLogger: AgentLogger = silentLogger;
export const serverLogger: AgentLogger = silentLogger;

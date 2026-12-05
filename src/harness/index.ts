/**
 * Harness Module
 *
 * The single-agent harness the CLI and UI run: settings in, agent and
 * conversation session out.
 */
export * from './ag-ui/encoder.js';
export * from './ag-ui/reducer.js';
export * from './checkpointLog.js';
export * from './checkpoints.js';
export * from './factory.js';
export * from './headless/index.js';
export * from './messages.js';
// Re-export PERMISSION_MODES via ../config/index.js so src/index.ts (which
// star-exports both ./harness and ./config) does not hit TS2308 until
// src/config/schema.ts imports PERMISSION_MODES from @elicollinson/solenoid-security.
export { PERMISSION_MODES } from '../config/index.js';
export {
  DEFAULT_PERMISSION_MODE,
  capabilityFor,
  resolvePermission,
  resolveScopedPermission,
  withPermissions,
  type PermissionMode,
  type PermissionRules,
  type PermissionScope,
  type PermissionStore,
  type ResolvedPermission,
  type ScopedPermissionInput,
  type WithPermissionsOptions,
} from './permissions.js';
export * from './profile.js';
export * from './prompt.js';
export * from './references.js';
export * from './session.js';
export * from './skills.js';
export * from './subagents.js';
export * from './toolGroups.js';

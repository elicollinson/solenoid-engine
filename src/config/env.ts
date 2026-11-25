/**
 * Pure environment & settings accessors (zero YAML or filesystem side effects).
 */
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { AppSettings, ProviderName } from './schema.js';

const SOLENOID_CONFIG_DIR = '.solenoid';

export const PROVIDER_KEY_ENV: Record<ProviderName, string> = {
  lmstudio: 'LMSTUDIO_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  omlx: 'OMLX_API_KEY',
};

function secret(envVar: string, fromFile: string | undefined): string | undefined {
  return process.env[envVar] || fromFile || undefined;
}

export function getProviderApiKey(
  provider: ProviderName,
  settings: AppSettings
): string | undefined {
  return secret(PROVIDER_KEY_ENV[provider], settings.providers[provider].api_key);
}

export function getSearchApiKey(settings: AppSettings): string | undefined {
  if (settings.search.provider !== 'brave') return undefined;
  return secret('BRAVE_SEARCH_API_KEY', settings.search.brave_search_api_key);
}

export function getSqliteCheckpointPath(settings: AppSettings): string {
  if (settings.checkpoints.sqlite_path) {
    return resolve(settings.checkpoints.sqlite_path);
  }
  if (process.env.NODE_ENV === 'test') {
    return ':memory:';
  }
  return resolve(homedir(), SOLENOID_CONFIG_DIR, 'checkpoints.db');
}

export interface SupabaseCredentials {
  url: string;
  apiKey: string;
  tablePrefix: string;
}

export function getSupabaseCheckpointConfig(
  settings: AppSettings
): SupabaseCredentials | undefined {
  const supabase = settings.checkpoints.supabase;
  const url = secret('SUPABASE_URL', supabase.url);
  const apiKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    supabase.api_key ||
    undefined;
  if (!url || !apiKey) return undefined;
  return { url, apiKey, tablePrefix: supabase.table_prefix };
}

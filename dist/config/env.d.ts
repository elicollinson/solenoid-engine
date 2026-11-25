import type { AppSettings, ProviderName } from './schema.js';
export declare const PROVIDER_KEY_ENV: Record<ProviderName, string>;
export declare function getProviderApiKey(provider: ProviderName, settings: AppSettings): string | undefined;
export declare function getSearchApiKey(settings: AppSettings): string | undefined;
export declare function getSqliteCheckpointPath(settings: AppSettings): string;
export interface SupabaseCredentials {
    url: string;
    apiKey: string;
    tablePrefix: string;
}
export declare function getSupabaseCheckpointConfig(settings: AppSettings): SupabaseCredentials | undefined;
//# sourceMappingURL=env.d.ts.map
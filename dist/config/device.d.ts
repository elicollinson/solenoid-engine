/**
 * Turn an OS hostname into a clean slug, or generate a readable fallback when
 * the hostname is generic or looks like a container ID.
 */
export declare function deriveDeviceName(rawHostname?: string, seed?: string): string;
/**
 * Generate a readable `<adjective>-<noun>-<shorthex>` device name.
 * When `seed` is given (such as a device UUID), the name is deterministic.
 */
export declare function generateRandomDeviceName(seed?: string): string;
//# sourceMappingURL=device.d.ts.map
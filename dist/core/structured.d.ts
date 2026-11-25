/**
 * Structured Output
 *
 * Recovering and validating the JSON a structured run ends with.
 */
import { z } from 'zod';
/**
 * Lenient JSON recovery for backends that don't enforce the schema: peel off
 * code fences or surrounding prose. Validation still happens through zod.
 */
export declare function extractJson(raw: string): string;
export declare function validateStructured(raw: string, schema: z.ZodType): {
    ok: true;
    data: unknown;
} | {
    ok: false;
    error: string;
};
//# sourceMappingURL=structured.d.ts.map
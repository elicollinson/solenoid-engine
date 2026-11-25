/**
 * Display Components
 *
 * The contract between display tools and every surface that draws them.
 * A display tool's content travels as an AG-UI activity whose
 * `activityType` names one of these components; each surface keeps a
 * catalog mapping the type to its own component (the terminal UI's is
 * ../ui/components/catalog.tsx) and validates content against the schema
 * here before drawing it. A surface that has no component for a type, such
 * as a voice channel, skips it.
 *
 * Tables are not a component: a markdown table is already part of the
 * answer and every surface renders it, while a table component invited the
 * model to write the same table both ways.
 */
import type { z } from 'zod';
export * from './chart.js';
export declare const COMPONENTS: {
    'solenoid.chart': z.ZodDiscriminatedUnion<[z.ZodObject<{
        chartType: z.ZodLiteral<"bar">;
        title: z.ZodOptional<z.ZodString>;
        data: z.ZodArray<z.ZodObject<{
            label: z.ZodString;
            value: z.ZodNumber;
            color: z.ZodOptional<z.ZodString>;
        }, z.core.$strip>>;
        sort: z.ZodOptional<z.ZodEnum<{
            none: "none";
            asc: "asc";
            desc: "desc";
        }>>;
        showValue: z.ZodOptional<z.ZodEnum<{
            none: "none";
            right: "right";
            inside: "inside";
        }>>;
        width: z.ZodOptional<z.ZodNumber>;
    }, z.core.$strip>, z.ZodObject<{
        chartType: z.ZodLiteral<"stackedBar">;
        title: z.ZodOptional<z.ZodString>;
        data: z.ZodArray<z.ZodObject<{
            label: z.ZodString;
            value: z.ZodNumber;
            color: z.ZodOptional<z.ZodString>;
        }, z.core.$strip>>;
        mode: z.ZodOptional<z.ZodEnum<{
            percentage: "percentage";
            absolute: "absolute";
        }>>;
        showLabels: z.ZodOptional<z.ZodBoolean>;
        showValues: z.ZodOptional<z.ZodBoolean>;
        width: z.ZodOptional<z.ZodNumber>;
    }, z.core.$strip>, z.ZodObject<{
        chartType: z.ZodLiteral<"line">;
        title: z.ZodOptional<z.ZodString>;
        series: z.ZodArray<z.ZodObject<{
            label: z.ZodOptional<z.ZodString>;
            data: z.ZodArray<z.ZodNumber>;
            color: z.ZodOptional<z.ZodString>;
        }, z.core.$strip>>;
        height: z.ZodOptional<z.ZodNumber>;
        width: z.ZodOptional<z.ZodNumber>;
        showYAxis: z.ZodOptional<z.ZodBoolean>;
        xLabels: z.ZodOptional<z.ZodArray<z.ZodString>>;
        yDomain: z.ZodOptional<z.ZodTuple<[z.ZodNumber, z.ZodNumber], null>>;
    }, z.core.$strip>, z.ZodObject<{
        chartType: z.ZodLiteral<"sparkline">;
        title: z.ZodOptional<z.ZodString>;
        data: z.ZodArray<z.ZodNumber>;
        colorScheme: z.ZodOptional<z.ZodEnum<{
            red: "red";
            blue: "blue";
            green: "green";
        }>>;
        mode: z.ZodOptional<z.ZodEnum<{
            block: "block";
            braille: "braille";
        }>>;
        threshold: z.ZodOptional<z.ZodNumber>;
    }, z.core.$strip>], "chartType">;
};
export type ComponentType = keyof typeof COMPONENTS;
//# sourceMappingURL=index.d.ts.map
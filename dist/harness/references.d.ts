import type { ChatImage, ChatMessage } from '../core/index.js';
export interface Reference {
    kind: string;
    id: string;
    /** What the content was when the reference was made (its hash); a mismatch on resolve is an error. */
    version?: string;
}
export interface ListReference {
    kind: 'list';
    id: string;
    count: number;
}
/** What a model can take as input. Audio has no message form yet, so a resolver may not answer with it. */
export type MediaKind = 'text' | 'image' | 'audio';
export interface Resolved {
    mediaType: string;
    /** Text content, or a caption for bytes. */
    text?: string;
    /** Image bytes, as the model should receive them. */
    bytes?: Uint8Array;
    hash: string;
    size: number;
    /** From a source whose content must not reach traces or logs. */
    private: boolean;
    /** A short name for a person reading a run, such as a filename. Never content. */
    label?: string;
}
export type Resolver = (ref: Reference) => Promise<Resolved>;
export type ReferenceResolutionErrorCode = 'unknown_kind' | 'missing' | 'too_large' | 'changed' | 'unsupported';
/** A reference that cannot be turned into content. Never retried: the input is at fault, not the run. */
export declare class ReferenceResolutionError extends Error {
    readonly code: ReferenceResolutionErrorCode;
    readonly reference: Reference;
    constructor(code: ReferenceResolutionErrorCode, reference: Reference, message: string);
}
export declare const describeReference: (ref: Reference) => string;
/** The media a media type is. Anything not image or audio reads as text. */
export declare function mediaKindOf(mediaType: string): MediaKind;
/** sha256 of content, hex: the id of scratch content and the hash a resolver reports. */
export declare function contentHash(value: string | Uint8Array): string;
export interface ResolverRegistration {
    resolve: Resolver;
    /** The media this kind resolves to, checked against a skill's input when work is queued. */
    media: readonly MediaKind[];
    /** Whether the reference still names something, without reading it. Defaults to yes. */
    exists?: (ref: Reference) => boolean | Promise<boolean>;
}
/** One resolver per reference kind, registered by the app. */
export declare class ReferenceRegistry {
    private readonly byKind;
    register(kind: string, registration: ResolverRegistration): this;
    has(kind: string): boolean;
    kinds(): string[];
    media(kind: string): readonly MediaKind[];
    exists(ref: Reference): Promise<boolean>;
    /** The content a reference names. Fails when the kind is unknown or the content changed. */
    resolve(ref: Reference): Promise<Resolved>;
}
type Awaitable<T> = T | Promise<T>;
/** One entry of a list: the reference, and a stable key from its source. */
export interface ListItem {
    key: string;
    ref: Reference;
}
export interface NewList {
    items: readonly ListItem[];
    /** The run that made it, for retention. */
    rootId?: string;
    private?: boolean;
}
export interface ListStore {
    create(list: NewList): Awaitable<ListReference>;
    /** A list's items in order, or undefined when there is no such list. */
    read(id: string): Awaitable<ListItem[] | undefined>;
}
export interface ScratchEntry {
    text: string;
    private: boolean;
}
export interface ScratchStore {
    /** Keep `text` and answer with a `scratch` reference whose id is its hash. */
    put(entry: ScratchEntry & {
        rootId?: string;
    }): Awaitable<Reference>;
    get(id: string): Awaitable<ScratchEntry | undefined>;
}
export declare const SCRATCH_KIND = "scratch";
export declare const LIST_KIND = "list";
/** The resolver for scratch content. */
export declare function scratchResolver(store: ScratchStore): ResolverRegistration;
export declare function isListReference(value: unknown): value is ListReference;
export interface ResolvedItem extends ListItem {
    resolved: Resolved;
}
/** What a session's first message is made of, before anything is resolved into it. */
export interface SessionInput {
    /** The task as text: the skill's parameters and anything else the caller wrote. */
    head: string;
    items: readonly ListItem[];
}
export interface ComposedInput {
    /** What the model reads: the head, then each item's content or a note that its image is attached. */
    text: string;
    images: ChatImage[];
    /** What a person watching the run reads: the head and each item's name, never its content. */
    threadText: string;
    /** True when any item came from a private source. */
    private: boolean;
}
/** Put resolved content into the opening message, in item order. */
export declare function composeInput(head: string, items: readonly ResolvedItem[]): ComposedInput;
/** Resolve every item of an input. The first that cannot be resolved fails the lot. */
export declare function resolveInput(input: SessionInput, registry: ReferenceRegistry): Promise<ResolvedItem[]>;
/** The metadata that marks a message as composed from `input`, to send with it. */
export declare function inputMetadata(input: SessionInput, items: readonly ResolvedItem[]): Record<string, unknown>;
/** Messages as a checkpoint keeps them: a composed message without what was resolved into it. */
export declare function dehydrateMessages(messages: readonly ChatMessage[]): ChatMessage[];
/** Whether any message was saved without its resolved content. */
export declare function needsHydration(messages: readonly ChatMessage[]): boolean;
/**
 * Messages as the model should read them again: each stored input resolved
 * anew. Content that is gone, or no longer what it was, fails the resume.
 */
export declare function hydrateMessages(messages: readonly ChatMessage[], registry: ReferenceRegistry | undefined): Promise<ChatMessage[]>;
export {};
//# sourceMappingURL=references.d.ts.map
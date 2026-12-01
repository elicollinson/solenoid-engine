/**
 * References
 *
 * Content moves between agents by reference, never inline. A reference names
 * a piece of content (a photo, a run of messages, text another agent wrote);
 * the app registers one resolver per kind, and the harness resolves a
 * session's references when it starts, before any model call, and puts the
 * content in the opening message. An agent holds no tool for reading one.
 *
 * - A list is itself a reference: a fetch tool answers with a list reference
 *   (a count and a small sample), so the agent that fans work out never sees
 *   item content and never copies ids.
 * - The scratch store gives a home to content that has none, such as text an
 *   agent wrote. Its id is the hash of the content.
 * - A checkpoint stores the reference, not the content: the opening message is
 *   saved without what was resolved into it (`dehydrateMessages`) and resolved
 *   again when the session is resumed (`hydrateMessages`).
 * - A resolver marks its result private; a session with a private input runs
 *   untraced, and what it writes to scratch is private too.
 */
import { createHash } from 'node:crypto';
import { SOLENOID_METADATA_KEY } from './ag-ui/reducer.js';
/** A reference that cannot be turned into content. Never retried: the input is at fault, not the run. */
export class ReferenceResolutionError extends Error {
    code;
    reference;
    constructor(code, reference, message) {
        super(message);
        this.code = code;
        this.reference = reference;
        this.name = 'ReferenceResolutionError';
    }
}
export const describeReference = (ref) => `${ref.kind}:${ref.id}`;
/** The media a media type is. Anything not image or audio reads as text. */
export function mediaKindOf(mediaType) {
    if (mediaType.startsWith('image/'))
        return 'image';
    if (mediaType.startsWith('audio/'))
        return 'audio';
    return 'text';
}
/** sha256 of content, hex: the id of scratch content and the hash a resolver reports. */
export function contentHash(value) {
    return createHash('sha256').update(value).digest('hex');
}
/** One resolver per reference kind, registered by the app. */
export class ReferenceRegistry {
    byKind = new Map();
    register(kind, registration) {
        if (this.byKind.has(kind))
            throw new Error(`Reference kind "${kind}" is already registered`);
        this.byKind.set(kind, registration);
        return this;
    }
    has(kind) {
        return this.byKind.has(kind);
    }
    kinds() {
        return [...this.byKind.keys()];
    }
    media(kind) {
        return this.byKind.get(kind)?.media ?? [];
    }
    async exists(ref) {
        const registration = this.byKind.get(ref.kind);
        if (!registration)
            return false;
        return registration.exists ? registration.exists(ref) : true;
    }
    /** The content a reference names. Fails when the kind is unknown or the content changed. */
    async resolve(ref) {
        const registration = this.byKind.get(ref.kind);
        if (!registration) {
            throw new ReferenceResolutionError('unknown_kind', ref, `No resolver is registered for "${ref.kind}" references`);
        }
        const resolved = await registration.resolve(ref);
        if (ref.version !== undefined && resolved.hash !== ref.version) {
            throw new ReferenceResolutionError('changed', ref, `${describeReference(ref)} has changed since it was referenced`);
        }
        if (mediaKindOf(resolved.mediaType) === 'audio') {
            throw new ReferenceResolutionError('unsupported', ref, `${describeReference(ref)} is audio, which cannot be given to a model yet`);
        }
        return resolved;
    }
}
export const SCRATCH_KIND = 'scratch';
export const LIST_KIND = 'list';
/** The resolver for scratch content. */
export function scratchResolver(store) {
    return {
        media: ['text'],
        exists: async (ref) => Boolean(await store.get(ref.id)),
        resolve: async (ref) => {
            const entry = await store.get(ref.id);
            if (!entry) {
                throw new ReferenceResolutionError('missing', ref, `${describeReference(ref)} is gone (expired or never written)`);
            }
            return {
                mediaType: 'text/plain',
                text: entry.text,
                hash: contentHash(entry.text),
                size: entry.text.length,
                private: entry.private,
            };
        },
    };
}
export function isListReference(value) {
    const ref = value;
    return (Boolean(ref) &&
        typeof ref === 'object' &&
        ref?.kind === LIST_KIND &&
        typeof ref.id === 'string' &&
        typeof ref.count === 'number');
}
const itemTitle = (item, index, resolved) => `## Item ${index + 1}: ${describeReference(item.ref)}${resolved?.label ? ` (${resolved.label})` : ''}`;
/** Put resolved content into the opening message, in item order. */
export function composeInput(head, items) {
    const images = [];
    const blocks = [];
    const names = [];
    items.forEach((item, index) => {
        const { resolved } = item;
        const title = itemTitle(item, index, resolved);
        names.push(`${title} · ${resolved.mediaType}, ${resolved.size} bytes`);
        if (mediaKindOf(resolved.mediaType) === 'image') {
            if (!resolved.bytes) {
                throw new ReferenceResolutionError('missing', item.ref, `${describeReference(item.ref)} resolved to an image with no bytes`);
            }
            images.push({
                mimeType: resolved.mediaType,
                data: Buffer.from(resolved.bytes).toString('base64'),
            });
            blocks.push(`${title}\n[Image ${images.length} attached to this message]${resolved.text ? `\n${resolved.text}` : ''}`);
            return;
        }
        blocks.push(`${title}\n${resolved.text ?? ''}`);
    });
    const join = (parts) => [head.trim(), ...parts].filter(Boolean).join('\n\n');
    return {
        text: join(blocks),
        images,
        threadText: join(names),
        private: items.some((item) => item.resolved.private),
    };
}
/** Resolve every item of an input. The first that cannot be resolved fails the lot. */
export async function resolveInput(input, registry) {
    const resolved = [];
    for (const item of input.items) {
        resolved.push({ ...item, resolved: await registry.resolve(item.ref) });
    }
    return resolved;
}
// ---------------------------------------------------------------------------
// Checkpoints keep the reference, not the content
// ---------------------------------------------------------------------------
/** Where a message keeps the input it was composed from, under `metadata.solenoid`. */
const INPUT_KEY = 'input';
function storedInput(message) {
    const solenoid = message.metadata?.[SOLENOID_METADATA_KEY];
    return solenoid?.[INPUT_KEY];
}
function withStoredInput(message, input) {
    const solenoid = (message.metadata?.[SOLENOID_METADATA_KEY] ?? {});
    return {
        ...message,
        metadata: { ...message.metadata, [SOLENOID_METADATA_KEY]: { ...solenoid, [INPUT_KEY]: input } },
    };
}
/** The metadata that marks a message as composed from `input`, to send with it. */
export function inputMetadata(input, items) {
    const stored = {
        head: input.head,
        items: input.items.map(({ key, ref }) => ({ key, ref })),
        hashes: items.map((item) => item.resolved.hash),
    };
    return { [SOLENOID_METADATA_KEY]: { [INPUT_KEY]: stored } };
}
/** Messages as a checkpoint keeps them: a composed message without what was resolved into it. */
export function dehydrateMessages(messages) {
    return messages.map((message) => {
        const input = storedInput(message);
        if (!input || input.dehydrated)
            return message;
        const { images: _images, ...rest } = message;
        return withStoredInput({ ...rest, content: input.head }, { ...input, dehydrated: true });
    });
}
/** Whether any message was saved without its resolved content. */
export function needsHydration(messages) {
    return messages.some((message) => storedInput(message)?.dehydrated);
}
/**
 * Messages as the model should read them again: each stored input resolved
 * anew. Content that is gone, or no longer what it was, fails the resume.
 */
export async function hydrateMessages(messages, registry) {
    const out = [];
    for (const message of messages) {
        const input = storedInput(message);
        if (!input?.dehydrated) {
            out.push(message);
            continue;
        }
        if (!registry) {
            throw new Error('This session holds references and the harness has no reference registry');
        }
        const items = await resolveInput(input, registry);
        items.forEach((item, index) => {
            if (input.hashes[index] !== undefined && item.resolved.hash !== input.hashes[index]) {
                throw new ReferenceResolutionError('changed', item.ref, `${describeReference(item.ref)} has changed since this session started`);
            }
        });
        const composed = composeInput(input.head, items);
        const { dehydrated: _dehydrated, ...kept } = input;
        out.push(withStoredInput({
            ...message,
            content: composed.text,
            ...(composed.images.length ? { images: composed.images } : {}),
        }, kept));
    }
    return out;
}
//# sourceMappingURL=references.js.map
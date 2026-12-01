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
import type { ChatImage, ChatMessage } from '../core/index.js';
import { SOLENOID_METADATA_KEY } from './ag-ui/reducer.js';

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

export type ReferenceResolutionErrorCode =
  | 'unknown_kind'
  | 'missing'
  | 'too_large'
  | 'changed'
  | 'unsupported';

/** A reference that cannot be turned into content. Never retried: the input is at fault, not the run. */
export class ReferenceResolutionError extends Error {
  constructor(
    readonly code: ReferenceResolutionErrorCode,
    readonly reference: Reference,
    message: string
  ) {
    super(message);
    this.name = 'ReferenceResolutionError';
  }
}

export const describeReference = (ref: Reference): string => `${ref.kind}:${ref.id}`;

/** The media a media type is. Anything not image or audio reads as text. */
export function mediaKindOf(mediaType: string): MediaKind {
  if (mediaType.startsWith('image/')) return 'image';
  if (mediaType.startsWith('audio/')) return 'audio';
  return 'text';
}

/** sha256 of content, hex: the id of scratch content and the hash a resolver reports. */
export function contentHash(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface ResolverRegistration {
  resolve: Resolver;
  /** The media this kind resolves to, checked against a skill's input when work is queued. */
  media: readonly MediaKind[];
  /** Whether the reference still names something, without reading it. Defaults to yes. */
  exists?: (ref: Reference) => boolean | Promise<boolean>;
}

/** One resolver per reference kind, registered by the app. */
export class ReferenceRegistry {
  private readonly byKind = new Map<string, ResolverRegistration>();

  register(kind: string, registration: ResolverRegistration): this {
    if (this.byKind.has(kind)) throw new Error(`Reference kind "${kind}" is already registered`);
    this.byKind.set(kind, registration);
    return this;
  }

  has(kind: string): boolean {
    return this.byKind.has(kind);
  }

  kinds(): string[] {
    return [...this.byKind.keys()];
  }

  media(kind: string): readonly MediaKind[] {
    return this.byKind.get(kind)?.media ?? [];
  }

  async exists(ref: Reference): Promise<boolean> {
    const registration = this.byKind.get(ref.kind);
    if (!registration) return false;
    return registration.exists ? registration.exists(ref) : true;
  }

  /** The content a reference names. Fails when the kind is unknown or the content changed. */
  async resolve(ref: Reference): Promise<Resolved> {
    const registration = this.byKind.get(ref.kind);
    if (!registration) {
      throw new ReferenceResolutionError(
        'unknown_kind',
        ref,
        `No resolver is registered for "${ref.kind}" references`
      );
    }
    const resolved = await registration.resolve(ref);
    if (ref.version !== undefined && resolved.hash !== ref.version) {
      throw new ReferenceResolutionError(
        'changed',
        ref,
        `${describeReference(ref)} has changed since it was referenced`
      );
    }
    if (mediaKindOf(resolved.mediaType) === 'audio') {
      throw new ReferenceResolutionError(
        'unsupported',
        ref,
        `${describeReference(ref)} is audio, which cannot be given to a model yet`
      );
    }
    return resolved;
  }
}

// ---------------------------------------------------------------------------
// Lists and scratch: storage the app provides
// ---------------------------------------------------------------------------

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
  put(entry: ScratchEntry & { rootId?: string }): Awaitable<Reference>;
  get(id: string): Awaitable<ScratchEntry | undefined>;
}

export const SCRATCH_KIND = 'scratch';
export const LIST_KIND = 'list';

/** The resolver for scratch content. */
export function scratchResolver(store: ScratchStore): ResolverRegistration {
  return {
    media: ['text'],
    exists: async (ref) => Boolean(await store.get(ref.id)),
    resolve: async (ref) => {
      const entry = await store.get(ref.id);
      if (!entry) {
        throw new ReferenceResolutionError(
          'missing',
          ref,
          `${describeReference(ref)} is gone (expired or never written)`
        );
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

export function isListReference(value: unknown): value is ListReference {
  const ref = value as Partial<ListReference> | null;
  return (
    Boolean(ref) &&
    typeof ref === 'object' &&
    ref?.kind === LIST_KIND &&
    typeof ref.id === 'string' &&
    typeof ref.count === 'number'
  );
}

// ---------------------------------------------------------------------------
// The opening message: resolved content, placed where the model reads it
// ---------------------------------------------------------------------------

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

const itemTitle = (item: ListItem, index: number, resolved?: Resolved): string =>
  `## Item ${index + 1}: ${describeReference(item.ref)}${resolved?.label ? ` (${resolved.label})` : ''}`;

/** Put resolved content into the opening message, in item order. */
export function composeInput(head: string, items: readonly ResolvedItem[]): ComposedInput {
  const images: ChatImage[] = [];
  const blocks: string[] = [];
  const names: string[] = [];
  items.forEach((item, index) => {
    const { resolved } = item;
    const title = itemTitle(item, index, resolved);
    names.push(`${title} · ${resolved.mediaType}, ${resolved.size} bytes`);
    if (mediaKindOf(resolved.mediaType) === 'image') {
      if (!resolved.bytes) {
        throw new ReferenceResolutionError(
          'missing',
          item.ref,
          `${describeReference(item.ref)} resolved to an image with no bytes`
        );
      }
      images.push({
        mimeType: resolved.mediaType,
        data: Buffer.from(resolved.bytes).toString('base64'),
      });
      blocks.push(
        `${title}\n[Image ${images.length} attached to this message]${resolved.text ? `\n${resolved.text}` : ''}`
      );
      return;
    }
    blocks.push(`${title}\n${resolved.text ?? ''}`);
  });
  const join = (parts: string[]) => [head.trim(), ...parts].filter(Boolean).join('\n\n');
  return {
    text: join(blocks),
    images,
    threadText: join(names),
    private: items.some((item) => item.resolved.private),
  };
}

/** Resolve every item of an input. The first that cannot be resolved fails the lot. */
export async function resolveInput(
  input: SessionInput,
  registry: ReferenceRegistry
): Promise<ResolvedItem[]> {
  const resolved: ResolvedItem[] = [];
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

interface StoredInput extends SessionInput {
  /** Each item's hash when first resolved: a resume that resolves to something else stops. */
  hashes: string[];
  /** Set on the stored copy, whose content is the head alone. */
  dehydrated?: boolean;
}

function storedInput(message: ChatMessage): StoredInput | undefined {
  const solenoid = message.metadata?.[SOLENOID_METADATA_KEY] as Record<string, unknown> | undefined;
  return solenoid?.[INPUT_KEY] as StoredInput | undefined;
}

function withStoredInput(message: ChatMessage, input: StoredInput): ChatMessage {
  const solenoid = (message.metadata?.[SOLENOID_METADATA_KEY] ?? {}) as Record<string, unknown>;
  return {
    ...message,
    metadata: { ...message.metadata, [SOLENOID_METADATA_KEY]: { ...solenoid, [INPUT_KEY]: input } },
  };
}

/** The metadata that marks a message as composed from `input`, to send with it. */
export function inputMetadata(
  input: SessionInput,
  items: readonly ResolvedItem[]
): Record<string, unknown> {
  const stored: StoredInput = {
    head: input.head,
    items: input.items.map(({ key, ref }) => ({ key, ref })),
    hashes: items.map((item) => item.resolved.hash),
  };
  return { [SOLENOID_METADATA_KEY]: { [INPUT_KEY]: stored } };
}

/** Messages as a checkpoint keeps them: a composed message without what was resolved into it. */
export function dehydrateMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map((message) => {
    const input = storedInput(message);
    if (!input || input.dehydrated) return message;
    const { images: _images, ...rest } = message;
    return withStoredInput({ ...rest, content: input.head }, { ...input, dehydrated: true });
  });
}

/** Whether any message was saved without its resolved content. */
export function needsHydration(messages: readonly ChatMessage[]): boolean {
  return messages.some((message) => storedInput(message)?.dehydrated);
}

/**
 * Messages as the model should read them again: each stored input resolved
 * anew. Content that is gone, or no longer what it was, fails the resume.
 */
export async function hydrateMessages(
  messages: readonly ChatMessage[],
  registry: ReferenceRegistry | undefined
): Promise<ChatMessage[]> {
  const out: ChatMessage[] = [];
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
        throw new ReferenceResolutionError(
          'changed',
          item.ref,
          `${describeReference(item.ref)} has changed since this session started`
        );
      }
    });
    const composed = composeInput(input.head, items);
    const { dehydrated: _dehydrated, ...kept } = input;
    out.push(
      withStoredInput(
        {
          ...message,
          content: composed.text,
          ...(composed.images.length ? { images: composed.images } : {}),
        },
        kept
      )
    );
  }
  return out;
}

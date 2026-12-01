/**
 * References.
 *
 * What these guard: content is resolved through the app's resolvers and placed
 * in the opening message; a checkpoint keeps the reference and never the
 * content; and content that is gone or changed stops a resume before the
 * model is asked anything.
 */
import { describe, expect, test } from 'bun:test';
import type { ChatMessage } from '../../src/core/index.js';
import {
  InMemoryScratchStore,
  ReferenceRegistry,
  ReferenceResolutionError,
  type Resolved,
  type SessionInput,
  composeInput,
  contentHash,
  dehydrateMessages,
  hydrateMessages,
  inputMetadata,
  isListReference,
  mediaKindOf,
  needsHydration,
  resolveInput,
  scratchResolver,
} from '../../src/harness/index.js';

const PNG = new Uint8Array([137, 80, 78, 71]);

function registry(photos: Record<string, Uint8Array>, notes: Record<string, string>) {
  return new ReferenceRegistry()
    .register('photo', {
      media: ['image'],
      exists: (ref) => ref.id in photos,
      resolve: async (ref): Promise<Resolved> => {
        const bytes = photos[ref.id];
        if (!bytes) throw new ReferenceResolutionError('missing', ref, `photo ${ref.id} is gone`);
        return {
          mediaType: 'image/png',
          bytes,
          hash: contentHash(bytes),
          size: bytes.length,
          private: false,
          label: `${ref.id}.png`,
        };
      },
    })
    .register('note', {
      media: ['text'],
      resolve: async (ref): Promise<Resolved> => {
        const text = notes[ref.id];
        if (text === undefined)
          throw new ReferenceResolutionError('missing', ref, `note ${ref.id} is gone`);
        return {
          mediaType: 'text/plain',
          text,
          hash: contentHash(text),
          size: text.length,
          private: ref.id.startsWith('private'),
        };
      },
    });
}

describe('the registry', () => {
  test('resolves by kind, and says so when a kind has no resolver', async () => {
    const refs = registry({ p1: PNG }, {});
    expect((await refs.resolve({ kind: 'photo', id: 'p1' })).mediaType).toBe('image/png');
    await expect(refs.resolve({ kind: 'video', id: 'v1' })).rejects.toMatchObject({
      code: 'unknown_kind',
    });
    expect(refs.media('photo')).toEqual(['image']);
    expect(await refs.exists({ kind: 'photo', id: 'nope' })).toBe(false);
    expect(() =>
      refs.register('photo', { media: ['image'], resolve: async () => ({}) as Resolved })
    ).toThrow();
  });

  test('a reference with a version fails when the content is no longer that', async () => {
    const refs = registry({}, { n1: 'now different' });
    await expect(
      refs.resolve({ kind: 'note', id: 'n1', version: contentHash('as it was') })
    ).rejects.toMatchObject({
      code: 'changed',
    });
    expect(
      (await refs.resolve({ kind: 'note', id: 'n1', version: contentHash('now different') })).text
    ).toBe('now different');
  });

  test('audio is refused: there is no way to hand it to a model yet', async () => {
    const refs = new ReferenceRegistry().register('clip', {
      media: ['audio'],
      resolve: async () => ({
        mediaType: 'audio/wav',
        bytes: PNG,
        hash: 'h',
        size: 4,
        private: false,
      }),
    });
    await expect(refs.resolve({ kind: 'clip', id: 'c1' })).rejects.toMatchObject({
      code: 'unsupported',
    });
    expect(mediaKindOf('audio/wav')).toBe('audio');
    expect(mediaKindOf('application/json')).toBe('text');
  });
});

describe('scratch', () => {
  test("an entry's id is the hash of its text, and private sticks", async () => {
    const store = new InMemoryScratchStore();
    const ref = store.put({ text: 'a question', private: false });
    expect(ref).toEqual({ kind: 'scratch', id: contentHash('a question') });
    store.put({ text: 'a question', private: true });
    const resolved = await scratchResolver(store).resolve(ref);
    expect(resolved).toMatchObject({ text: 'a question', private: true, mediaType: 'text/plain' });
    await expect(
      scratchResolver(store).resolve({ kind: 'scratch', id: 'missing' })
    ).rejects.toMatchObject({ code: 'missing' });
  });
});

describe('the opening message', () => {
  const input: SessionInput = {
    head: 'Run the task.',
    items: [
      { key: 'p1', ref: { kind: 'photo', id: 'p1' } },
      { key: 'n1', ref: { kind: 'note', id: 'n1' } },
    ],
  };

  test('text is placed in the message, an image is attached, and the thread names both without content', async () => {
    const items = await resolveInput(input, registry({ p1: PNG }, { n1: 'the secret body' }));
    const composed = composeInput(input.head, items);
    expect(composed.text).toContain('Run the task.');
    expect(composed.text).toContain(
      '## Item 1: photo:p1 (p1.png)\n[Image 1 attached to this message]'
    );
    expect(composed.text).toContain('## Item 2: note:n1\nthe secret body');
    expect(composed.images).toEqual([
      { mimeType: 'image/png', data: Buffer.from(PNG).toString('base64') },
    ]);
    expect(composed.threadText).not.toContain('the secret body');
    expect(composed.threadText).toContain('note:n1');
    expect(composed.private).toBe(false);
  });

  test('one private item makes the whole input private', async () => {
    const privateInput = {
      head: 'x',
      items: [{ key: 'k', ref: { kind: 'note', id: 'private-1' } }],
    };
    const items = await resolveInput(privateInput, registry({}, { 'private-1': 'shh' }));
    expect(composeInput('x', items).private).toBe(true);
  });

  test('the first item that cannot be resolved fails the lot', async () => {
    await expect(resolveInput(input, registry({}, { n1: 'x' }))).rejects.toBeInstanceOf(
      ReferenceResolutionError
    );
  });
});

describe('what a checkpoint keeps', () => {
  const input: SessionInput = {
    head: 'Run the task.',
    items: [
      { key: 'p1', ref: { kind: 'photo', id: 'p1' } },
      { key: 'n1', ref: { kind: 'note', id: 'n1' } },
    ],
  };

  async function opening(refs: ReferenceRegistry): Promise<ChatMessage> {
    const items = await resolveInput(input, refs);
    const composed = composeInput(input.head, items);
    return {
      role: 'user',
      content: composed.text,
      images: composed.images,
      metadata: inputMetadata(input, items),
    };
  }

  test('the saved message has the reference and neither the text nor the bytes', async () => {
    const refs = registry({ p1: PNG }, { n1: 'the secret body' });
    const reply: ChatMessage = { role: 'assistant', content: 'ok' };
    const saved = dehydrateMessages([await opening(refs), reply]);
    const text = JSON.stringify(saved);
    expect(text).not.toContain('the secret body');
    expect(text).not.toContain(Buffer.from(PNG).toString('base64'));
    expect(text).toContain('"id":"p1"');
    expect(saved[0]!.content).toBe('Run the task.');
    expect(saved[0]!.images).toBeUndefined();
    expect(saved[1]).toBe(reply);
    expect(needsHydration(saved)).toBe(true);
    // Saving what was already saved changes nothing.
    expect(dehydrateMessages(saved)).toEqual(saved);
  });

  test('resuming resolves again and gives the model the same message', async () => {
    const refs = registry({ p1: PNG }, { n1: 'the secret body' });
    const original = await opening(refs);
    const hydrated = await hydrateMessages(dehydrateMessages([original]), refs);
    expect(hydrated[0]!.content).toBe(original.content);
    expect(hydrated[0]!.images).toEqual(original.images);
    expect(needsHydration(hydrated)).toBe(false);
  });

  test('content that changed or went missing stops the resume', async () => {
    const saved = dehydrateMessages([await opening(registry({ p1: PNG }, { n1: 'as it was' }))]);
    await expect(
      hydrateMessages(saved, registry({ p1: PNG }, { n1: 'edited since' }))
    ).rejects.toMatchObject({ code: 'changed' });
    await expect(hydrateMessages(saved, registry({}, { n1: 'as it was' }))).rejects.toMatchObject({
      code: 'missing',
    });
    await expect(hydrateMessages(saved, undefined)).rejects.toThrow(/no reference registry/);
  });

  test('a message with no input is left exactly as it is', async () => {
    const plain: ChatMessage[] = [{ role: 'user', content: 'hello' }];
    expect(dehydrateMessages(plain)[0]).toBe(plain[0]);
    expect(needsHydration(plain)).toBe(false);
  });
});

describe('a list reference', () => {
  test('is told from anything else', () => {
    expect(isListReference({ kind: 'list', id: 'l1', count: 3 })).toBe(true);
    expect(isListReference({ kind: 'photo', id: 'p1' })).toBe(false);
    expect(isListReference(null)).toBe(false);
  });
});

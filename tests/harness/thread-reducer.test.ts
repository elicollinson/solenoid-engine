/**
 * The AG-UI reducer's framing, on random event streams: what the Dafny model
 * verification/dafny/models/standalone/threadReducer.dfy proves of the
 * operations it is built from, checked here on the real applyEvent.
 */
import { describe, expect, test } from 'bun:test';
import { type AGUIEvent, EventType, type Message } from '@ag-ui/core';
import { applyEvent } from '../../src/harness/index.js';

function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  return { next, pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T };
}

/** Ids the way the encoder makes them: a space per kind of message. */
const ASSISTANTS = ['a1', 'a2', 'a3'];
const REASONING = ['r1', 'r2'];
const USERS = ['u1', 'u2'];
const CALLS = ['call_0', 'call_1', 'call_2'];

/** A random event, and the id of the one message it may touch (undefined: none). */
function randomEvent(r: ReturnType<typeof random>, thread: readonly Message[]) {
  const kind = r.pick([
    'text_start',
    'text',
    'reasoning_start',
    'reasoning',
    'call_start',
    'args',
    'result',
    'activity',
    'other',
  ] as const);
  const callId = r.pick(CALLS);
  switch (kind) {
    case 'text_start': {
      const user = r.next() < 0.3;
      const messageId = r.pick(user ? USERS : ASSISTANTS);
      const event = {
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: user ? 'user' : 'assistant',
      };
      return { event, touches: messageId };
    }
    case 'text': {
      const messageId = r.pick([...USERS, ...ASSISTANTS]);
      return {
        event: { type: EventType.TEXT_MESSAGE_CONTENT, messageId, delta: 'x' },
        touches: messageId,
      };
    }
    case 'reasoning_start': {
      const messageId = r.pick(REASONING);
      return {
        event: { type: EventType.REASONING_MESSAGE_START, messageId, role: 'reasoning' },
        touches: messageId,
      };
    }
    case 'reasoning': {
      const messageId = r.pick(REASONING);
      return {
        event: { type: EventType.REASONING_MESSAGE_CONTENT, messageId, delta: 'y' },
        touches: messageId,
      };
    }
    case 'call_start': {
      const parentMessageId = r.pick(ASSISTANTS);
      return {
        event: {
          type: EventType.TOOL_CALL_START,
          toolCallId: callId,
          toolCallName: 'look',
          parentMessageId,
        },
        touches: parentMessageId,
      };
    }
    case 'args': {
      const caller = thread.findLast(
        (m) => m.role === 'assistant' && m.toolCalls?.some((c) => c.id === callId)
      );
      return {
        event: { type: EventType.TOOL_CALL_ARGS, toolCallId: callId, delta: '{' },
        touches: caller?.id,
      };
    }
    case 'result':
      return {
        event: {
          type: EventType.TOOL_CALL_RESULT,
          messageId: `${callId}:result`,
          toolCallId: callId,
          content: 'ok',
          role: 'tool',
        },
        touches: `${callId}:result`,
      };
    case 'activity':
      return {
        event: {
          type: EventType.ACTIVITY_SNAPSHOT,
          messageId: `${callId}:display`,
          activityType: 'chart',
          content: { n: 1 },
          replace: r.next() < 0.5,
        },
        touches: `${callId}:display`,
      };
    default:
      return { event: { type: EventType.STEP_STARTED, stepName: 's' }, touches: undefined };
  }
}

const callIds = (thread: readonly Message[]) =>
  new Set(
    thread.flatMap((m) => (m.role === 'assistant' ? (m.toolCalls ?? []).map((c) => c.id) : []))
  );

describe('applyEvent', () => {
  test('touches at most the one message an event names, keeps ids unique, and never loses a tool call', () => {
    const r = random(20261215);
    for (let run = 0; run < 300; run++) {
      let thread: Message[] = [];
      for (let step = 0; step < 30; step++) {
        const { event, touches } = randomEvent(r, thread);
        const next = applyEvent(thread, event as AGUIEvent);

        // Nothing removed or reordered; at most one appended, at the end.
        expect(next.length === thread.length || next.length === thread.length + 1).toBe(true);
        if (next.length > thread.length) expect(next.at(-1)!.id).toBe(touches!);
        // Every message the event does not name is the very same object.
        thread.forEach((m, i) => {
          if (m.id !== touches) expect(next[i]).toBe(m);
          else expect(next[i]!.id).toBe(m.id);
        });
        // Ids stay unique.
        expect(new Set(next.map((m) => m.id)).size).toBe(next.length);
        // With the encoder's id spaces, a tool call once in the thread stays.
        for (const id of callIds(thread)) expect(callIds(next).has(id)).toBe(true);

        thread = next;
      }
    }
  });
});

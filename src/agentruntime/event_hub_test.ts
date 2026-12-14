// Tests for the read-only canonical observation bus (P1c).
//
// The properties that matter: every observer sees every canonical event exactly
// once and in order; observers cannot rewrite the canonical event; a throwing
// observer never terminates the Run; and an unobserved run is bit-for-bit the
// run it was before the bus existed.

import {
  assertEquals,
  assertMatch,
  assertNotStrictEquals,
  assertThrows,
} from "../compat/assert.ts";
import {
  EVENT_RUN_FINISHED,
  EVENT_TEXT_DELTA,
  type Event as AgentEvent,
  TASK_SUCCESS,
} from "../agent/events.ts";
import { ExecutionRuntime } from "./execution.ts";
import {
  EventSubscriptionScope,
  type RuntimeEventListener,
  RuntimeEventHub,
} from "./event_hub.ts";
import { test } from "#testing";

function textDelta(text: string): AgentEvent {
  return { type: EVENT_TEXT_DELTA, textDelta: text } as AgentEvent;
}

function runFinished(): AgentEvent {
  return {
    type: EVENT_RUN_FINISHED,
    status: TASK_SUCCESS,
  } as AgentEvent;
}

test("hub multicasts every event to every observer in order", () => {
  const hub = new RuntimeEventHub();
  const first: string[] = [];
  const second: string[] = [];
  hub.subscribe((ev) => first.push(String(ev.textDelta ?? ev.type)));
  hub.subscribe((ev) => second.push(String(ev.textDelta ?? ev.type)));
  assertEquals(hub.size, 2);
  hub.publish(textDelta("a"));
  hub.publish(textDelta("b"));
  hub.publish(runFinished());
  assertEquals(first, ["a", "b", String(EVENT_RUN_FINISHED)]);
  assertEquals(second, first);
});

test("unobserved publish does not touch the canonical event", () => {
  const hub = new RuntimeEventHub();
  assertEquals(hub.isEmpty, true);
  const ev = textDelta("hello");
  hub.publish(ev);
  // No subscriber means no clone and no freeze: the adapter's own event object
  // keeps its exact previous shape.
  assertEquals(Object.isFrozen(ev), false);
  assertEquals(ev.textDelta, "hello");
});

test("observers receive a frozen clone and cannot rewrite the event", () => {
  const hub = new RuntimeEventHub();
  let seen: Readonly<AgentEvent> | undefined;
  hub.subscribe((ev) => {
    seen = ev;
  });
  const original = textDelta("hello");
  hub.publish(original);
  assertNotStrictEquals(
    seen,
    original,
    "the observer must not get the live object",
  );
  assertEquals(Object.isFrozen(seen), true);
  assertEquals(seen?.textDelta, "hello");
  assertThrows(() => {
    (seen as { textDelta: string }).textDelta = "rewritten";
  }, TypeError);
  // The canonical event itself is untouched.
  assertEquals(original.textDelta, "hello");
});

test("a throwing observer is isolated and reported", () => {
  const hub = new RuntimeEventHub();
  const errors: unknown[] = [];
  hub.setErrorHandler((err) => errors.push(err));
  const seen: string[] = [];
  hub.subscribe(() => {
    throw new Error("observer exploded");
  });
  hub.subscribe((ev) => seen.push(String(ev.textDelta ?? ev.type)));
  hub.publish(textDelta("a"));
  hub.publish(textDelta("b"));
  assertEquals(seen, ["a", "b"], "later observers still receive every event");
  assertEquals(errors.length, 2);
  assertMatch(String((errors[0] as Error).message), /observer exploded/);
});

test("delivery is snapshotted: subscribing during publish does not change it", () => {
  const hub = new RuntimeEventHub();
  const late: string[] = [];
  hub.subscribe(() => {
    hub.subscribe((ev) => late.push(String(ev.textDelta ?? ev.type)));
  });
  hub.publish(textDelta("a"));
  assertEquals(late, []);
  hub.publish(textDelta("b"));
  assertEquals(late, ["b"], "the late observer starts from the next event");
});

test("duplicate registration is rejected and unsubscribe is idempotent", () => {
  const hub = new RuntimeEventHub();
  const listener: RuntimeEventListener = () => {};
  const unsubscribe = hub.subscribe(listener);
  assertThrows(() => hub.subscribe(listener), Error, "duplicate");
  unsubscribe();
  assertEquals(hub.size, 0);
  unsubscribe();
  assertEquals(hub.size, 0);
  hub.publish(textDelta("after"));
});

test("clear drops every registration", () => {
  const hub = new RuntimeEventHub();
  hub.subscribe(() => {});
  hub.subscribe(() => {});
  hub.clear();
  assertEquals(hub.size, 0);
});

test("EventSubscriptionScope releases only its own listeners in reverse", () => {
  const hub = new RuntimeEventHub();
  const kept: string[] = [];
  const scoped: string[] = [];
  hub.subscribe((ev) => kept.push(String(ev.textDelta ?? ev.type)));
  const scope = EventSubscriptionScope.create(hub);
  scope.contribute((ev) => scoped.push(`first:${ev.textDelta ?? ev.type}`));
  scope.contribute((ev) => scoped.push(`second:${ev.textDelta ?? ev.type}`));
  assertEquals(hub.size, 3);
  scope.release();
  assertEquals(scope.released, true);
  assertEquals(hub.size, 1);
  hub.publish(textDelta("x"));
  assertEquals(kept, ["x"]);
  assertEquals(scoped, []);
  // Idempotent, and no registration after release.
  scope.release();
  assertThrows(() => scope.contribute(() => {}), Error, "already released");
});

test("execution runtime publishes the canonical stream it observes", () => {
  const runtime = new ExecutionRuntime();
  const seen: string[] = [];
  runtime.observerHub.subscribe((ev) =>
    seen.push(String(ev.textDelta ?? ev.type)),
  );
  runtime.observeAgentEvent(textDelta("hello"));
  runtime.observeAgentEvent(runFinished());
  assertEquals(seen, ["hello", String(EVENT_RUN_FINISHED)]);
  // Observation is additive: the Runtime's own normalization is unchanged.
  runtime.observerHub.clear();
  runtime.observeAgentEvent(textDelta("silent"));
  assertEquals(seen, ["hello", String(EVENT_RUN_FINISHED)]);
});

test("execution runtime observation survives a throwing observer", () => {
  const runtime = new ExecutionRuntime();
  const errors: unknown[] = [];
  runtime.observerHub.setErrorHandler((err) => errors.push(err));
  runtime.observerHub.subscribe(() => {
    throw new Error("broken observer");
  });
  // The Runtime still consumes the event and returns its observation.
  const observation = runtime.observeAgentEvent(textDelta("hello"));
  assertEquals(observation, {});
  assertEquals(errors.length, 1);
});

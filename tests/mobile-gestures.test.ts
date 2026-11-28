import test from "node:test";
import assert from "node:assert/strict";
import { installTwoFingerContextMenu, TWO_FINGER_TAP_MAX_MS } from "../src/mobile-gestures.ts";

type Point = { identifier: number; clientX: number; clientY: number; target: EventTarget | null };

function setup() {
  const doc = new EventTarget();
  const menus: Event[] = [];
  const row = Object.assign(new EventTarget(), { isConnected: true }) as unknown as HTMLElement;
  row.addEventListener("contextmenu", (event) => menus.push(event));
  const scheduled: Array<() => void> = [];
  let clock = 0;
  installTwoFingerContextMenu({
    listen: (type, handler, options) => doc.addEventListener(type, handler, options),
    // No DOM tree here: a contextmenu dispatched on the document stands for one on the row.
    findRow: (target) => (target === row || target === doc ? row : null),
    createMenuEvent: () => new Event("contextmenu", { cancelable: true }),
    schedule: (callback) => scheduled.push(callback),
    now: () => clock,
  });

  const down = new Map<number, Point>();
  const touch = (type: string, changed: Point[]) => {
    if (type === "touchstart") for (const p of changed) down.set(p.identifier, p);
    if (type === "touchend" || type === "touchcancel") for (const p of changed) down.delete(p.identifier);
    const event = Object.assign(new Event(type), { touches: Array.from(down.values()), changedTouches: changed });
    doc.dispatchEvent(event);
  };
  const pointer = (type: string, id: number, pointerType = "touch") => {
    const event = Object.assign(new Event(type, { cancelable: true }), { pointerType, pointerId: id });
    doc.dispatchEvent(event);
    return event;
  };
  const at = (identifier: number, x = 10, y = 10, target: EventTarget | null = row): Point => ({ identifier, clientX: x, clientY: y, target });

  /** One finger: pointerdown then touchstart, as browsers order them. */
  const fingerDown = (id: number, x = 10, y = 10) => {
    pointer("pointerdown", id);
    touch("touchstart", [at(id, x, y)]);
  };
  const fingerUp = (id: number, x = 10, y = 10) => {
    const up = pointer("pointerup", id);
    touch("touchend", [at(id, x, y)]);
    return up;
  };
  const flush = () => { for (const callback of scheduled.splice(0)) callback(); };
  const contextmenu = (target: EventTarget = doc) => {
    const event = new Event("contextmenu", { cancelable: true });
    target.dispatchEvent(event);
    return event;
  };
  return { menus, row, touch, pointer, at, fingerDown, fingerUp, flush, contextmenu, scheduled, advance: (ms: number) => { clock += ms; } };
}

test("one two-finger tap opens the task menu, after both fingers lift", () => {
  const g = setup();
  g.fingerDown(1, 10, 10);
  g.fingerDown(2, 40, 12);
  const firstUp = g.fingerUp(1, 10, 10);
  assert.equal(g.scheduled.length, 0, "not while a finger is still down");
  const secondUp = g.fingerUp(2, 40, 12);
  assert.equal(g.scheduled.length, 1);
  g.flush();
  assert.equal(g.menus.length, 1);
  assert.equal(firstUp.cancelBubble, true, "first release does not also tap the task");
  assert.equal(secondUp.cancelBubble, true, "second release does not also tap the task");
});

test("the tap still counts when the browser cancels the pointers", () => {
  const g = setup();
  g.fingerDown(1, 10, 10);
  g.fingerDown(2, 40, 10);
  // Mobile browsers often cancel pointers once a second finger lands.
  g.pointer("pointercancel", 1);
  g.pointer("pointercancel", 2);
  g.touch("touchend", [g.at(1)]);
  g.touch("touchend", [g.at(2, 40, 10)]);
  g.flush();
  assert.equal(g.menus.length, 1);
});

test("both fingers lifting in one event also opens the menu", () => {
  const g = setup();
  g.pointer("pointerdown", 1);
  g.pointer("pointerdown", 2);
  g.touch("touchstart", [g.at(1, 10, 10), g.at(2, 40, 10)]);
  g.touch("touchend", [g.at(1, 10, 10), g.at(2, 40, 10)]);
  g.flush();
  assert.equal(g.menus.length, 1);
});

test("a long press no longer opens the menu, but a mouse right-click still does", () => {
  const g = setup();
  g.fingerDown(1);
  g.advance(600);
  const longPress = g.contextmenu(); // Android fires this while the finger is still down
  assert.equal(longPress.defaultPrevented, true);
  g.fingerUp(1);
  g.flush();
  assert.equal(g.menus.length, 0);

  g.advance(5000);
  const rightClick = g.contextmenu();
  assert.equal(rightClick.defaultPrevented, false);
});

test("single taps, slow holds, pinches, cancels and three fingers do not open the menu", () => {
  const single = setup();
  single.fingerDown(1);
  const up = single.fingerUp(1);
  single.flush();
  assert.equal(single.menus.length, 0);
  assert.equal(up.cancelBubble, false, "an ordinary tap still reaches the task");

  const slow = setup();
  slow.fingerDown(1);
  slow.fingerDown(2, 40, 10);
  slow.advance(TWO_FINGER_TAP_MAX_MS + 1);
  slow.fingerUp(1);
  slow.fingerUp(2, 40, 10);
  slow.flush();
  assert.equal(slow.menus.length, 0);

  const pinch = setup();
  pinch.fingerDown(1, 10, 10);
  pinch.fingerDown(2, 40, 10);
  pinch.touch("touchmove", [pinch.at(2, 90, 10)]);
  pinch.fingerUp(1);
  pinch.fingerUp(2, 90, 10);
  pinch.flush();
  assert.equal(pinch.menus.length, 0);

  const cancelled = setup();
  cancelled.fingerDown(1);
  cancelled.fingerDown(2, 40, 10);
  cancelled.touch("touchcancel", [cancelled.at(1), cancelled.at(2, 40, 10)]);
  cancelled.flush();
  assert.equal(cancelled.menus.length, 0);

  const three = setup();
  three.fingerDown(1);
  three.fingerDown(2, 30, 10);
  three.fingerDown(3, 50, 10);
  three.fingerUp(1);
  three.fingerUp(2, 30, 10);
  three.fingerUp(3, 50, 10);
  three.flush();
  assert.equal(three.menus.length, 0);
});

test("a lost pointer release cannot make later single taps stop working", () => {
  const g = setup();
  g.fingerDown(1);
  g.fingerDown(2, 40, 10);
  // Release events for pointer 2 never arrive; the touches still end.
  g.pointer("pointerup", 1);
  g.touch("touchend", [g.at(1), g.at(2, 40, 10)]);
  g.flush();
  g.menus.length = 0;

  g.fingerDown(7);
  const up = g.fingerUp(7);
  assert.equal(up.cancelBubble, false);
  g.flush();
  assert.equal(g.menus.length, 0);
});

test("mouse input is ignored", () => {
  const g = setup();
  g.pointer("pointerdown", 1, "mouse");
  g.pointer("pointerdown", 2, "mouse");
  const up = g.pointer("pointerup", 1, "mouse");
  assert.equal(up.cancelBubble, false);
  g.flush();
  assert.equal(g.menus.length, 0);
});

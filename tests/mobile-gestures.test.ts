import test from "node:test";
import assert from "node:assert/strict";
import { installTwoFingerContextMenu, TWO_FINGER_TAP_MAX_MS } from "../src/mobile-gestures.ts";

function setup() {
  const doc = new EventTarget();
  const menus: Event[] = [];
  const row = Object.assign(new EventTarget(), { isConnected: true }) as unknown as HTMLElement;
  row.addEventListener("contextmenu", (event) => menus.push(event));
  let clock = 0;
  installTwoFingerContextMenu({
    listen: (type, handler, options) => doc.addEventListener(type, handler, options),
    findRow: (event) => ((event as Event & { offRow?: boolean }).offRow ? null : row),
    createMenuEvent: () => new Event("contextmenu", { cancelable: true }),
    now: () => clock,
  });
  const pointer = (type: string, id: number, x = 10, y = 10, pointerType = "touch") => {
    const event = Object.assign(new Event(type, { cancelable: true }), { pointerType, pointerId: id, clientX: x, clientY: y });
    doc.dispatchEvent(event);
    return event;
  };
  const contextmenu = () => {
    const event = new Event("contextmenu", { cancelable: true });
    doc.dispatchEvent(event);
    return event;
  };
  return { menus, pointer, contextmenu, advance: (ms: number) => { clock += ms; } };
}

test("a two-finger tap opens the task menu once and neither release taps the task", () => {
  const { menus, pointer } = setup();
  pointer("pointerdown", 1, 10, 10);
  pointer("pointerdown", 2, 40, 12);
  const firstUp = pointer("pointerup", 1);
  const secondUp = pointer("pointerup", 2);
  assert.equal(menus.length, 1);
  assert.equal(firstUp.cancelBubble, true, "first release is stopped");
  assert.equal(secondUp.cancelBubble, true, "second release is stopped");
});

test("a long press no longer opens the menu, but a mouse right-click still does", () => {
  const { menus, pointer, contextmenu, advance } = setup();
  pointer("pointerdown", 1);
  advance(600);
  const longPress = contextmenu(); // Android fires this while the finger is still down
  assert.equal(longPress.defaultPrevented, true);
  pointer("pointerup", 1);
  assert.equal(menus.length, 0);

  advance(5000);
  const rightClick = contextmenu();
  assert.equal(rightClick.defaultPrevented, false);
});

test("single taps, slow holds, pinches and three-finger touches do not open the menu", () => {
  const single = setup();
  single.pointer("pointerdown", 1);
  single.pointer("pointerup", 1);
  assert.equal(single.menus.length, 0);

  const slow = setup();
  slow.pointer("pointerdown", 1);
  slow.pointer("pointerdown", 2, 40, 10);
  slow.advance(TWO_FINGER_TAP_MAX_MS + 1);
  slow.pointer("pointerup", 1);
  assert.equal(slow.menus.length, 0);

  const pinch = setup();
  pinch.pointer("pointerdown", 1, 10, 10);
  pinch.pointer("pointerdown", 2, 40, 10);
  pinch.pointer("pointermove", 2, 80, 10);
  pinch.pointer("pointerup", 1);
  assert.equal(pinch.menus.length, 0);

  const three = setup();
  three.pointer("pointerdown", 1);
  three.pointer("pointerdown", 2, 30, 10);
  three.pointer("pointerdown", 3, 50, 10);
  three.pointer("pointerup", 1);
  assert.equal(three.menus.length, 0);
});

test("mouse and pen input are ignored", () => {
  const { menus, pointer } = setup();
  pointer("pointerdown", 1, 10, 10, "mouse");
  pointer("pointerdown", 2, 40, 10, "mouse");
  pointer("pointerup", 1, 10, 10, "mouse");
  assert.equal(menus.length, 0);
});

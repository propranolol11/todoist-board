/**
 * Mobile task-menu gesture: a quick two-finger tap on a task opens its context
 * menu, and a long press no longer does (Android fires `contextmenu` for a
 * long press; iOS never does). The menu is opened by dispatching a
 * `contextmenu` event on the row, so the desktop code path (menu, drag
 * cancellation, selection) is reused unchanged.
 */

export interface TwoFingerMenuOptions {
  /** Registers a listener and its cleanup (Plugin.registerDomEvent). */
  listen: (type: string, handler: (event: Event) => void, options: AddEventListenerOptions) => void;
  /** The task row an event belongs to, or null. */
  findRow: (event: Event) => HTMLElement | null;
  /** Builds the contextmenu event dispatched on the row. */
  createMenuEvent: (x: number, y: number) => Event;
  now?: () => number;
}

/** A tap, not a pinch or a two-finger scroll. */
export const TWO_FINGER_TAP_MAX_MS = 500;
export const TWO_FINGER_TAP_MAX_MOVE_PX = 12;
/** Android fires contextmenu while the finger is still down; allow a little slack after. */
const LONG_PRESS_MENU_WINDOW_MS = 800;

type Touch = { x: number; y: number; row: HTMLElement | null };
type PointerLike = Event & { pointerType?: string; pointerId?: number; clientX?: number; clientY?: number };

export function installTwoFingerContextMenu(options: TwoFingerMenuOptions): void {
  const now = options.now ?? (() => Date.now());
  const touches = new Map<number, Touch>();
  const synthetic = new WeakSet<Event>();
  /** Pointers of a recognised gesture whose release must not also tap the task. */
  const swallowed = new Set<number>();
  let maxTouches = 0;
  let startedAt = 0;
  let moved = false;
  let lastTouchAt = Number.NEGATIVE_INFINITY;

  const isTouch = (event: PointerLike) => event.pointerType === "touch" && typeof event.pointerId === "number";

  options.listen("contextmenu", (event) => {
    if (synthetic.has(event)) return;
    // A mouse/trackpad right-click (e.g. iPad with a trackpad) still opens the menu.
    const fromTouch = touches.size > 0 || now() - lastTouchAt < LONG_PRESS_MENU_WINDOW_MS;
    if (!fromTouch || !options.findRow(event)) return;
    event.preventDefault();
    event.stopImmediatePropagation(); // also keeps the drag tracker from treating it as a menu
  }, { capture: true });

  options.listen("pointerdown", (raw) => {
    const event = raw as PointerLike;
    if (!isTouch(event)) return;
    lastTouchAt = now();
    if (touches.size === 0) {
      startedAt = now();
      moved = false;
      maxTouches = 0;
    }
    touches.set(event.pointerId!, { x: event.clientX ?? 0, y: event.clientY ?? 0, row: options.findRow(event) });
    maxTouches = Math.max(maxTouches, touches.size);
  }, { capture: true, passive: true });

  options.listen("pointermove", (raw) => {
    const event = raw as PointerLike;
    if (!isTouch(event)) return;
    const start = touches.get(event.pointerId!);
    if (!start) return;
    const distance = Math.max(Math.abs((event.clientX ?? 0) - start.x), Math.abs((event.clientY ?? 0) - start.y));
    if (distance > TWO_FINGER_TAP_MAX_MOVE_PX) moved = true;
  }, { capture: true, passive: true });

  const release = (raw: Event) => {
    const event = raw as PointerLike;
    if (!isTouch(event)) return;
    const id = event.pointerId!;
    lastTouchAt = now();
    if (swallowed.delete(id)) {
      touches.delete(id);
      event.stopPropagation();
      return;
    }
    if (!touches.has(id)) return;

    const isTap = event.type === "pointerup"
      && maxTouches === 2
      && touches.size === 2
      && !moved
      && now() - startedAt <= TWO_FINGER_TAP_MAX_MS;
    if (event.type === "pointercancel") moved = true;

    if (isTap) {
      const [first, second] = Array.from(touches.values());
      const row = first.row ?? second.row;
      if (row?.isConnected) {
        // Neither finger's release may also select/deselect the task.
        event.stopPropagation();
        for (const other of touches.keys()) if (other !== id) swallowed.add(other);
        const menuEvent = options.createMenuEvent((first.x + second.x) / 2, (first.y + second.y) / 2);
        synthetic.add(menuEvent);
        row.dispatchEvent(menuEvent);
      }
    }
    touches.delete(id);
  };
  options.listen("pointerup", release, { capture: true });
  options.listen("pointercancel", release, { capture: true });
}

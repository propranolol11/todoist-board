/**
 * Mobile task-menu gesture: one quick two-finger tap on a task opens its
 * context menu, and a long press no longer does (Android fires `contextmenu`
 * for a long press; iOS never does). The menu is opened by dispatching a
 * `contextmenu` event on the row, so the desktop path (menu, drag
 * cancellation, selection) is reused unchanged.
 *
 * Recognition uses touch events, not pointer events: when a second finger
 * lands, mobile browsers often send `pointercancel` (they start deciding on a
 * pinch or scroll), but touch events keep arriving. The menu opens only after
 * the last finger lifts, on the next tick, so no trailing touch/pointer event
 * of the same gesture can close it again.
 */

export interface TwoFingerMenuOptions {
  /** Registers a listener and its cleanup (Plugin.registerDomEvent). */
  listen: (type: string, handler: (event: Event) => void, options: AddEventListenerOptions) => void;
  /** The task row an event target belongs to, or null. */
  findRow: (target: EventTarget | null) => HTMLElement | null;
  /** Builds the contextmenu event dispatched on the row. */
  createMenuEvent: (x: number, y: number) => Event;
  /** Runs the menu opening after the gesture's own events are done. */
  schedule: (callback: () => void) => void;
  now?: () => number;
}

/** A tap, not a pinch or a two-finger scroll. */
export const TWO_FINGER_TAP_MAX_MS = 600;
export const TWO_FINGER_TAP_MAX_MOVE_PX = 15;
/** Android fires contextmenu while the finger is still down; allow a little slack after. */
const LONG_PRESS_MENU_WINDOW_MS = 800;

type TouchPoint = { identifier: number; clientX: number; clientY: number; target: EventTarget | null };
type TouchLike = Event & { touches?: ArrayLike<TouchPoint>; changedTouches?: ArrayLike<TouchPoint> };
type PointerLike = Event & { pointerType?: string; pointerId?: number };

const list = (points: ArrayLike<TouchPoint> | undefined): TouchPoint[] => Array.from(points ?? []);

export function installTwoFingerContextMenu(options: TwoFingerMenuOptions): void {
  const now = options.now ?? (() => Date.now());
  const synthetic = new WeakSet<Event>();

  // Touch-event gesture state.
  const starts = new Map<number, { x: number; y: number; row: HTMLElement | null }>();
  let maxTouches = 0;
  let startedAt = 0;
  let moved = false;
  let cancelled = false;
  let activeTouches = 0;
  let lastTouchAt = Number.NEGATIVE_INFINITY;

  // Pointer ids of fingers that were part of a multi-touch: their release must
  // not also tap (select/deselect) the task underneath.
  const activePointers = new Set<number>();
  const multiPointers = new Set<number>();

  options.listen("contextmenu", (event) => {
    if (synthetic.has(event)) return;
    // A mouse/trackpad right-click (e.g. iPad with a trackpad) still opens the menu.
    const fromTouch = activeTouches > 0 || now() - lastTouchAt < LONG_PRESS_MENU_WINDOW_MS;
    if (!fromTouch || !options.findRow(event.target)) return;
    event.preventDefault();
    event.stopImmediatePropagation(); // also keeps the drag tracker from treating it as a menu
  }, { capture: true });

  options.listen("touchstart", (raw) => {
    const event = raw as TouchLike;
    const touches = list(event.touches);
    const changed = list(event.changedTouches);
    lastTouchAt = now();
    if (starts.size === 0) {
      startedAt = now();
      moved = false;
      cancelled = false;
      maxTouches = 0;
    }
    for (const touch of changed) {
      starts.set(touch.identifier, { x: touch.clientX, y: touch.clientY, row: options.findRow(touch.target) });
    }
    activeTouches = touches.length;
    maxTouches = Math.max(maxTouches, touches.length, starts.size);
  }, { capture: true, passive: true });

  options.listen("touchmove", (raw) => {
    for (const touch of list((raw as TouchLike).changedTouches)) {
      const start = starts.get(touch.identifier);
      if (!start) continue;
      const distance = Math.max(Math.abs(touch.clientX - start.x), Math.abs(touch.clientY - start.y));
      if (distance > TWO_FINGER_TAP_MAX_MOVE_PX) moved = true;
    }
  }, { capture: true, passive: true });

  const touchEnd = (raw: Event) => {
    const event = raw as TouchLike;
    lastTouchAt = now();
    if (event.type === "touchcancel") cancelled = true;
    activeTouches = list(event.touches).length;
    if (activeTouches > 0) return; // wait for the last finger

    const points = Array.from(starts.values());
    const isTap = !cancelled
      && !moved
      && maxTouches === 2
      && points.length === 2
      && now() - startedAt <= TWO_FINGER_TAP_MAX_MS;
    starts.clear();
    if (!isTap) return;

    const row = points[0].row ?? points[1].row;
    if (!row) return;
    const x = (points[0].x + points[1].x) / 2;
    const y = (points[0].y + points[1].y) / 2;
    options.schedule(() => {
      if (!row.isConnected) return;
      const menuEvent = options.createMenuEvent(x, y);
      synthetic.add(menuEvent);
      row.dispatchEvent(menuEvent);
    });
  };
  options.listen("touchend", touchEnd, { capture: true, passive: true });
  options.listen("touchcancel", touchEnd, { capture: true, passive: true });

  options.listen("pointerdown", (raw) => {
    const event = raw as PointerLike;
    if (event.pointerType !== "touch" || typeof event.pointerId !== "number") return;
    // pointerdown precedes this finger's touchstart: no fingers down means any
    // remembered pointer is stale (its release was lost), so start clean.
    if (activeTouches === 0) {
      activePointers.clear();
      multiPointers.clear();
    }
    activePointers.add(event.pointerId);
    if (activePointers.size > 1) for (const id of activePointers) multiPointers.add(id);
  }, { capture: true, passive: true });

  const pointerEnd = (raw: Event) => {
    const event = raw as PointerLike;
    if (event.pointerType !== "touch" || typeof event.pointerId !== "number") return;
    activePointers.delete(event.pointerId);
    if (multiPointers.delete(event.pointerId)) event.stopPropagation();
  };
  options.listen("pointerup", pointerEnd, { capture: true });
  options.listen("pointercancel", pointerEnd, { capture: true });
}

export const DOUBLE_TAP_MS = 350;
export const LONG_PRESS_MS = 450;
export const LONG_PRESS_MOVE_THRESHOLD_PX = 10;
export const OPEN_DEDUPE_MS = 250;
export const POST_LONG_PRESS_CLICK_SHIELD_MS = 350;

export interface TapTrackerState {
  lastId: string | null;
  lastTime: number;
}

export interface OpenGuardState {
  lastId: string | null;
  lastTime: number;
}

/**
 * Records a completed tap on an item and returns `true` if it forms a double-tap
 * (two taps on the same item within `DOUBLE_TAP_MS`). Resets after matching so a
 * triple-tap doesn't fire a second open immediately.
 */
export function registerTap(
  state: TapTrackerState,
  itemId: string,
  now: number,
  windowMs = DOUBLE_TAP_MS
): boolean {
  const isDouble =
    state.lastId === itemId && state.lastTime > 0 && now - state.lastTime <= windowMs;
  if (isDouble) {
    state.lastId = null;
    state.lastTime = 0;
    return true;
  }
  state.lastId = itemId;
  state.lastTime = now;
  return false;
}

/**
 * Deduplicates rapid open calls for the same node (e.g. `pointerup` double-tap
 * immediately followed by browser synthetic `dblclick`).
 */
export function shouldFireOpen(
  guard: OpenGuardState,
  itemId: string,
  now: number,
  dedupeMs = OPEN_DEDUPE_MS
): boolean {
  if (guard.lastId === itemId && guard.lastTime > 0 && now - guard.lastTime < dedupeMs) {
    return false;
  }
  guard.lastId = itemId;
  guard.lastTime = now;
  return true;
}

/**
 * Returns `true` when a click event falls inside the post-long-press shield window,
 * preventing a synthetic click on finger lift from accidentally triggering item or
 * toolbar actions right after a long-press.
 */
export function shouldSuppressPostLongPressClick(
  lastLongPressAt: number,
  now: number,
  shieldMs = POST_LONG_PRESS_CLICK_SHIELD_MS
): boolean {
  if (lastLongPressAt <= 0) return false;
  const elapsed = now - lastLongPressAt;
  return elapsed >= 0 && elapsed < shieldMs;
}

/**
 * Returns `true` when pointer movement exceeds the scroll/drag jitter threshold,
 * meaning any active long-press timer should be cancelled.
 */
export function movedBeyondThreshold(
  startX: number,
  startY: number,
  currentX: number,
  currentY: number,
  thresholdPx = LONG_PRESS_MOVE_THRESHOLD_PX
): boolean {
  const dx = currentX - startX;
  const dy = currentY - startY;
  return dx * dx + dy * dy > thresholdPx * thresholdPx;
}

export interface LongPressController {
  start: (itemId: string, x: number, y: number, onTrigger: (id: string) => void) => void;
  move: (x: number, y: number) => void;
  cancel: () => void;
  isActive: () => boolean;
}

/**
 * Stateful long-press timer controller with movement cancellation.
 * Safe in both browser and jsdom/Vitest fake-timer tests.
 */
export function createLongPressController(
  durationMs = LONG_PRESS_MS,
  moveThresholdPx = LONG_PRESS_MOVE_THRESHOLD_PX
): LongPressController {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let startX = 0;
  let startY = 0;

  const cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  return {
    start: (itemId, x, y, onTrigger) => {
      cancel();
      startX = x;
      startY = y;
      timer = setTimeout(() => {
        timer = null;
        onTrigger(itemId);
      }, durationMs);
    },
    move: (x, y) => {
      if (timer !== null && movedBeyondThreshold(startX, startY, x, y, moveThresholdPx)) {
        cancel();
      }
    },
    cancel,
    isActive: () => timer !== null,
  };
}

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createLongPressController,
  DOUBLE_TAP_MS,
  LONG_PRESS_MS,
  movedBeyondThreshold,
  OPEN_DEDUPE_MS,
  POST_LONG_PRESS_CLICK_SHIELD_MS,
  registerTap,
  shouldFireOpen,
  shouldSuppressPostLongPressClick,
} from '../explorerGestures';

describe('explorerGestures', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('registerTap opens on double-tap within 350ms on same item and resets after match', () => {
    const tracker = { lastId: null, lastTime: 0 };

    expect(registerTap(tracker, 'node-1', 1000)).toBe(false);
    expect(registerTap(tracker, 'node-1', 1000 + DOUBLE_TAP_MS)).toBe(true);
    // Triple-tap immediately after should start a fresh pair, not open again
    expect(registerTap(tracker, 'node-1', 1000 + DOUBLE_TAP_MS + 50)).toBe(false);
  });

  it('registerTap does not fire double-tap across different items or after window expires', () => {
    const tracker = { lastId: null, lastTime: 0 };

    expect(registerTap(tracker, 'node-1', 1000)).toBe(false);
    expect(registerTap(tracker, 'node-2', 1100)).toBe(false);
    expect(registerTap(tracker, 'node-2', 1100 + DOUBLE_TAP_MS + 1)).toBe(false);
  });

  it('shouldFireOpen deduplicates pointerup double-tap + dblclick within 250ms', () => {
    const guard = { lastId: null, lastTime: 0 };

    expect(shouldFireOpen(guard, 'node-1', 1000)).toBe(true);
    expect(shouldFireOpen(guard, 'node-1', 1000 + OPEN_DEDUPE_MS - 1)).toBe(false);
    expect(shouldFireOpen(guard, 'node-1', 1000 + OPEN_DEDUPE_MS)).toBe(true);
    expect(shouldFireOpen(guard, 'node-2', 1000 + OPEN_DEDUPE_MS + 10)).toBe(true);
  });

  it('movedBeyondThreshold detects pointer movement > 10px', () => {
    expect(movedBeyondThreshold(10, 10, 16, 18)).toBe(false); // distance = 10px exact
    expect(movedBeyondThreshold(10, 10, 17, 18)).toBe(true); // distance > 10px
  });

  it('createLongPressController fires after 450ms and cancels on move > 10px or pointer end', () => {
    vi.useFakeTimers();
    const onTrigger = vi.fn();
    const controller = createLongPressController();

    // 1. Triggers after 450ms when pointer stays within 10px
    controller.start('node-1', 100, 100, onTrigger);
    controller.move(105, 105);
    vi.advanceTimersByTime(LONG_PRESS_MS - 1);
    expect(onTrigger).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onTrigger).toHaveBeenCalledTimes(1);
    expect(onTrigger).toHaveBeenCalledWith('node-1');

    // 2. Cancels when pointer moves > 10px (scrolling)
    onTrigger.mockClear();
    controller.start('node-2', 100, 100, onTrigger);
    controller.move(112, 100);
    expect(controller.isActive()).toBe(false);
    vi.advanceTimersByTime(LONG_PRESS_MS + 100);
    expect(onTrigger).not.toHaveBeenCalled();

    // 3. Cancels on explicit cancel() (pointerup/pointercancel/pointerleave)
    controller.start('node-3', 50, 50, onTrigger);
    vi.advanceTimersByTime(200);
    controller.cancel();
    vi.advanceTimersByTime(LONG_PRESS_MS);
    expect(onTrigger).not.toHaveBeenCalled();
  });

  it('shouldSuppressPostLongPressClick swallows synthetic clicks for 350ms after long-press', () => {
    expect(POST_LONG_PRESS_CLICK_SHIELD_MS).toBe(350);
    expect(shouldSuppressPostLongPressClick(0, 1000)).toBe(false);
    expect(shouldSuppressPostLongPressClick(1000, 999)).toBe(false);
    expect(shouldSuppressPostLongPressClick(1000, 1000)).toBe(true);
    expect(shouldSuppressPostLongPressClick(1000, 1000 + POST_LONG_PRESS_CLICK_SHIELD_MS - 1)).toBe(
      true
    );
    expect(shouldSuppressPostLongPressClick(1000, 1000 + POST_LONG_PRESS_CLICK_SHIELD_MS)).toBe(
      false
    );
    expect(shouldSuppressPostLongPressClick(1000, 1000 + 200, 150)).toBe(false);
    expect(shouldSuppressPostLongPressClick(1000, 1000 + 149, 150)).toBe(true);
  });
});

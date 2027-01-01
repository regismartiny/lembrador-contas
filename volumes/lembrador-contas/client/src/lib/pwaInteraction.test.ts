import { describe, expect, test } from 'bun:test';
import { disablePwaZoom } from './pwaInteraction';

function dispatchEventWithProps(
  target: EventTarget,
  type: string,
  extra: Record<string, unknown> = {},
  cancelable = true
): Event {
  const event = new Event(type, { cancelable });
  Object.assign(event, extra);
  target.dispatchEvent(event);
  return event;
}

describe('disablePwaZoom', () => {
  test('registers non-passive listeners for gesture, touchstart, and wheel events', () => {
    const recorded: Array<{ type: string; options: unknown }> = [];
    const target = new EventTarget();
    const originalAdd = target.addEventListener.bind(target);
    target.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions
    ) => {
      recorded.push({ type, options });
      return originalAdd(type, listener, options);
    }) as typeof target.addEventListener;

    const cleanup = disablePwaZoom(target);

    for (const type of ['gesturestart', 'gesturechange', 'gestureend', 'touchstart', 'wheel']) {
      const entry = recorded.find(item => item.type === type);
      expect(entry).toBeDefined();
      expect(entry?.options).toEqual({ passive: false });
    }
    expect(recorded.some(item => item.type === 'touchmove')).toBe(false);
    expect(recorded.some(item => item.type === 'keydown')).toBe(true);

    cleanup();
  });

  test('prevents WebKit gesture zoom events', () => {
    const target = new EventTarget();
    const cleanup = disablePwaZoom(target);

    for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
      const event = dispatchEventWithProps(target, type);
      expect(event.defaultPrevented).toBe(true);
    }

    cleanup();
  });

  test('prevents multi-touch touchstart while allowing single-finger or empty touches', () => {
    const target = new EventTarget();
    const cleanup = disablePwaZoom(target);

    expect(dispatchEventWithProps(target, 'touchstart').defaultPrevented).toBe(false);
    expect(dispatchEventWithProps(target, 'touchstart', { touches: [] }).defaultPrevented).toBe(
      false
    );
    expect(
      dispatchEventWithProps(target, 'touchstart', { touches: [{ id: 1 }] }).defaultPrevented
    ).toBe(false);
    expect(
      dispatchEventWithProps(target, 'touchstart', { touches: [{ id: 1 }, { id: 2 }] })
        .defaultPrevented
    ).toBe(true);

    cleanup();
  });

  test('prevents Ctrl+wheel and Meta+wheel zoom while allowing normal scrolling', () => {
    const target = new EventTarget();
    const cleanup = disablePwaZoom(target);

    expect(
      dispatchEventWithProps(target, 'wheel', { ctrlKey: false, metaKey: false }).defaultPrevented
    ).toBe(false);
    expect(dispatchEventWithProps(target, 'wheel', { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(dispatchEventWithProps(target, 'wheel', { metaKey: true }).defaultPrevented).toBe(true);

    cleanup();
  });

  test('prevents Ctrl/Cmd keyboard zoom shortcuts while allowing regular typing and other shortcuts', () => {
    const target = new EventTarget();
    const cleanup = disablePwaZoom(target);

    for (const payload of [
      { ctrlKey: true, key: '+' },
      { ctrlKey: true, key: '-' },
      { ctrlKey: true, key: '=' },
      { ctrlKey: true, key: '0' },
      { metaKey: true, code: 'Equal' },
      { metaKey: true, code: 'Minus' },
      { metaKey: true, code: 'Digit0' },
      { ctrlKey: true, code: 'NumpadAdd' },
      { ctrlKey: true, code: 'NumpadSubtract' },
      { ctrlKey: true, code: 'Numpad0' },
    ]) {
      expect(dispatchEventWithProps(target, 'keydown', payload).defaultPrevented).toBe(true);
    }

    for (const payload of [
      { key: '+' },
      { key: '-' },
      { key: '0' },
      { ctrlKey: true, key: 'c' },
      { ctrlKey: true, altKey: true, key: '0' },
    ]) {
      expect(dispatchEventWithProps(target, 'keydown', payload).defaultPrevented).toBe(false);
    }

    cleanup();
  });

  test('skips preventDefault when event is not cancelable', () => {
    const target = new EventTarget();
    const cleanup = disablePwaZoom(target);

    let called = false;
    const event = new Event('touchstart', { cancelable: false });
    Object.assign(event, { touches: [{ id: 1 }, { id: 2 }] });
    event.preventDefault = () => {
      called = true;
    };
    target.dispatchEvent(event);

    expect(called).toBe(false);
    cleanup();
  });

  test('handles null target safely and is idempotent across repeated calls and cleanups', () => {
    const noopCleanup = disablePwaZoom(null);
    expect(() => noopCleanup()).not.toThrow();

    const target = new EventTarget();
    const firstCleanup = disablePwaZoom(target);
    const secondCleanup = disablePwaZoom(target);

    // First cleanup was already replaced, so calling it must not disable the second registration
    firstCleanup();
    expect(dispatchEventWithProps(target, 'gesturestart').defaultPrevented).toBe(true);

    // Calling secondCleanup removes all listeners cleanly and is safe to call twice
    secondCleanup();
    secondCleanup();

    for (const type of ['gesturestart', 'gesturechange', 'gestureend']) {
      expect(dispatchEventWithProps(target, type).defaultPrevented).toBe(false);
    }
    expect(
      dispatchEventWithProps(target, 'touchstart', { touches: [{ id: 1 }, { id: 2 }] })
        .defaultPrevented
    ).toBe(false);
    expect(dispatchEventWithProps(target, 'wheel', { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(
      dispatchEventWithProps(target, 'keydown', { ctrlKey: true, key: '+' }).defaultPrevented
    ).toBe(false);
  });
});

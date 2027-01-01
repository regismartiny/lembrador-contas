const ZOOM_KEYS = new Set(['+', '-', '=', '0']);
const ZOOM_CODES = new Set([
  'Equal',
  'Minus',
  'Digit0',
  'NumpadAdd',
  'NumpadSubtract',
  'Numpad0',
]);

const activeCleanups = new WeakMap<EventTarget, () => void>();

function preventIfCancelable(event: Event): void {
  if (event.cancelable) {
    event.preventDefault();
  }
}

/**
 * Prevents pinch-to-zoom, trackpad/Ctrl+wheel zoom, and keyboard zoom shortcuts in the PWA.
 *
 * iOS Safari ignores `user-scalable=no` in the viewport meta tag for multi-finger
 * pinch gestures, so we also intercept WebKit `gesture*` events and multi-touch
 * `touchstart` (rather than `touchmove`, avoiding main-thread scroll blocking).
 *
 * Idempotent per target: calling again on the same target replaces the previous listeners.
 */
export function disablePwaZoom(
  target: EventTarget | null = typeof document !== 'undefined' ? document : null
): () => void {
  if (!target) {
    return () => {};
  }

  activeCleanups.get(target)?.();

  const preventGestureZoom = (event: Event) => {
    preventIfCancelable(event);
  };

  const preventMultiTouchZoom = (event: Event) => {
    const touches = (event as { touches?: { length: number } }).touches;
    if (touches && touches.length > 1) {
      preventIfCancelable(event);
    }
  };

  const preventWheelZoom = (event: Event) => {
    const wheel = event as { ctrlKey?: boolean; metaKey?: boolean };
    if (wheel.ctrlKey || wheel.metaKey) {
      preventIfCancelable(event);
    }
  };

  const preventKeyboardZoom = (event: Event) => {
    const keyEvent = event as {
      ctrlKey?: boolean;
      metaKey?: boolean;
      altKey?: boolean;
      key?: string;
      code?: string;
    };
    if (!(keyEvent.ctrlKey || keyEvent.metaKey) || keyEvent.altKey) {
      return;
    }
    if (
      (keyEvent.key && ZOOM_KEYS.has(keyEvent.key)) ||
      (keyEvent.code && ZOOM_CODES.has(keyEvent.code))
    ) {
      preventIfCancelable(event);
    }
  };

  const nonPassiveOptions: AddEventListenerOptions = { passive: false };

  target.addEventListener('gesturestart', preventGestureZoom, nonPassiveOptions);
  target.addEventListener('gesturechange', preventGestureZoom, nonPassiveOptions);
  target.addEventListener('gestureend', preventGestureZoom, nonPassiveOptions);
  target.addEventListener('touchstart', preventMultiTouchZoom, nonPassiveOptions);
  target.addEventListener('wheel', preventWheelZoom, nonPassiveOptions);
  target.addEventListener('keydown', preventKeyboardZoom);

  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    target.removeEventListener('gesturestart', preventGestureZoom);
    target.removeEventListener('gesturechange', preventGestureZoom);
    target.removeEventListener('gestureend', preventGestureZoom);
    target.removeEventListener('touchstart', preventMultiTouchZoom);
    target.removeEventListener('wheel', preventWheelZoom);
    target.removeEventListener('keydown', preventKeyboardZoom);
    if (activeCleanups.get(target) === cleanup) {
      activeCleanups.delete(target);
    }
  };

  activeCleanups.set(target, cleanup);
  return cleanup;
}

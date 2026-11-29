// Keyboard helpers shared by every component that handles keys itself.

interface KeyLike {
  isComposing?: boolean;
  keyCode?: number;
  /** React synthetic events: the DOM event */
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}

/**
 * True while an IME composition owns the key (Chinese / Japanese input: Enter commits the candidate,
 * Escape cancels it). Such keys must never submit, close or navigate. WebKit reports the key that ends a
 * composition with `isComposing === false` but `keyCode === 229`, so both are checked; React's synthetic
 * event only exposes `isComposing` on `nativeEvent`.
 */
export function isImeKey(e: KeyLike): boolean {
  return !!(e.nativeEvent?.isComposing || e.isComposing || e.keyCode === 229 || e.nativeEvent?.keyCode === 229);
}

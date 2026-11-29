// A callback that can be cut loose from its target. Long-lived event sources (a Tauri Channel stays
// registered on window.__TAURI_INTERNALS__ until the backend ends it) keep their handler alive; handing them
// `handler` instead of the real callback means `detach()` releases everything the callback closed over
// (e.g. a disposed xterm with its scrollback). Defined at module level so the wrapper's closure holds
// only `target`, never the caller's scope.

export interface Detachable<A extends unknown[]> {
  handler: (...args: A) => void;
  detach: () => void;
}

export function detachable<A extends unknown[]>(fn: (...args: A) => void): Detachable<A> {
  let target: ((...args: A) => void) | null = fn;
  return {
    handler: (...args: A) => {
      target?.(...args);
    },
    detach: () => {
      target = null;
    },
  };
}

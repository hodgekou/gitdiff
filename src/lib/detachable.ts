// A callback that can be cut loose from its target. Long-lived event sources (a Tauri Channel stays
// registered until the backend ends it) keep their handler alive; `detach()` releases everything the real
// callback closed over (e.g. a disposed xterm). Module-level so the wrapper's closure holds only `target`.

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

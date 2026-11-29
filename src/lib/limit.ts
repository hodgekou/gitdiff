// A small promise semaphore: runs at most `max` tasks at once, the rest wait in FIFO order.

export interface Limiter {
  /** Run `task` once a slot is free; the slot is released when it settles (also on failure). */
  run<T>(task: () => Promise<T>): Promise<T>;
  /** tasks running now */
  readonly running: number;
  /** tasks waiting for a slot */
  readonly queued: number;
}

export function createLimiter(max: number): Limiter {
  const limit = Math.max(1, Math.floor(max));
  let running = 0;
  const waiting: (() => void)[] = [];
  const release = () => {
    running--;
    const next = waiting.shift();
    if (next) next();
  };
  return {
    run<T>(task: () => Promise<T>): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        const start = () => {
          running++;
          let p: Promise<T>;
          try {
            p = task();
          } catch (e) {
            p = Promise.reject(e);
          }
          // free the slot before the caller resumes, so it sees accurate counters
          p.then(
            (v) => {
              release();
              resolve(v);
            },
            (e) => {
              release();
              reject(e);
            },
          );
        };
        if (running < limit) start();
        else waiting.push(start);
      });
    },
    get running() {
      return running;
    },
    get queued() {
      return waiting.length;
    },
  };
}

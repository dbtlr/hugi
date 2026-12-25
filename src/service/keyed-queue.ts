/** Runs the work for one key at a time, in the order it was asked for. Other keys do not wait. */
export type KeyedQueue = <Result>(key: string, work: () => Promise<Result>) => Promise<Result>;

export function createKeyedQueue(): KeyedQueue {
  /** What the next work for each key waits for. It never rejects. */
  const last = new Map<string, Promise<void>>();
  return async (key, work) => {
    const before = last.get(key);
    const { promise: ended, resolve: end } = Promise.withResolvers<void>();
    last.set(key, ended);
    try {
      await before;
      return await work();
    } finally {
      if (last.get(key) === ended) {
        last.delete(key);
      }
      end();
    }
  };
}

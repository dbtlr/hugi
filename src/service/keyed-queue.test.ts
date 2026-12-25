import { expect, test } from 'bun:test';

import { createKeyedQueue } from './keyed-queue';

test('work for one key runs one at a time, and another key does not wait', async () => {
  const inOrder = createKeyedQueue();
  const first = Promise.withResolvers<void>();
  const seen: string[] = [];
  const slow = inOrder('a', async () => {
    await first.promise;
    seen.push('a1');
  });
  const second = inOrder('a', async () => {
    seen.push('a2');
  });
  await inOrder('b', async () => {
    seen.push('b');
  });
  expect(seen).toEqual(['b']);
  first.resolve();
  await Promise.all([slow, second]);
  expect(seen).toEqual(['b', 'a1', 'a2']);
});

test('work that fails does not hold up the next', async () => {
  const inOrder = createKeyedQueue();
  const failed = inOrder('a', async () => {
    throw new Error('no');
  });
  expect(failed).rejects.toThrow('no');
  expect(await inOrder('a', async () => 'done')).toBe('done');
});

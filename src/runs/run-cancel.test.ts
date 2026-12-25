import { expect, test } from 'bun:test';

import type { AskedBy } from './record';
import { createRunCancel, createRunCancelSlot } from './run-cancel';

const RUN_ID = '2026-12-25T100000Z-aaaaaaaaa-Abc123';
const by = (name: string): AskedBy => ({
  askedAt: '2026-12-25T10:01:00.000Z',
  browser: { id: 'ab12cd34', name },
});

test('the first request interrupts the run, and a second changes nothing', () => {
  const cancel = createRunCancel(RUN_ID);
  expect(cancel.signal.aborted).toBe(false);
  expect(cancel.ask(by('Safari on Mac'))).toBe(true);
  expect(cancel.signal.aborted).toBe(true);
  expect(cancel.ask(by('Firefox on Linux'))).toBe(true);
  expect(cancel.asked()?.browser.name).toBe('Safari on Mac');
});

test('a run that has its verdict cannot be canceled', () => {
  const cancel = createRunCancel(RUN_ID);
  cancel.close();
  expect(cancel.ask(by('Safari on Mac'))).toBe(false);
  expect(cancel.signal.aborted).toBe(false);
  expect(cancel.asked()).toBeUndefined();
});

test('a second request after the run ended is still no refusal', () => {
  const cancel = createRunCancel(RUN_ID);
  cancel.ask(by('Safari on Mac'));
  cancel.close();
  expect(cancel.ask(by('Safari on Mac'))).toBe(true);
});

test('each run gets a cancel of its own', () => {
  const slot = createRunCancelSlot();
  expect(slot.current()).toBeUndefined();
  slot.begin(RUN_ID).ask(by('Safari on Mac'));
  const next = slot.begin('2026-12-25T110000Z-bbbbbbbbb-Abc123');
  expect(slot.current()).toBe(next);
  expect(next.signal.aborted).toBe(false);
});

import { expect, test } from 'bun:test';

import { advanceUntilSettled, FakeClock, FakeSpawn, FakeTart } from './fake-tart';

const VM = 'hugi-run-t';

/** The message of the error a promise rejects with. */
async function failureMessage(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return 'did not reject';
}

function runningTart(): FakeTart {
  const tart = new FakeTart(new FakeClock(), { steps: {} });
  tart.run(VM, { readOnlyShares: [] });
  return tart;
}

test('exec rejects a launcher whose stdin has no numeric step header', async () => {
  const tart = runningTart();
  expect(await failureMessage(tart.exec(VM, ['bash', '-s'], { stdin: 'echo hi\n' }))).toMatch(
    /# hugi-step N/u,
  );
  expect(await failureMessage(tart.exec(VM, ['bash', '-s'], { stdin: '# hugi-step x\n' }))).toMatch(
    /# hugi-step N/u,
  );
  expect(tart.events).not.toContainEqual(expect.stringMatching(/^step /u));
});

test('exec with an already-aborted signal answers as an aborted call and starts nothing', async () => {
  const tart = runningTart();
  const result = await tart.exec(VM, ['bash', '-s'], {
    signal: AbortSignal.abort(),
    stdin: '# hugi-step 1\n',
  });
  expect(result).toEqual({ exitCode: 143 });
  expect(tart.events).not.toContain('step 1');
});

test('advanceUntilSettled throws, naming the pending timers, when the work never settles', async () => {
  const clock = new FakeClock();
  const never = clock.sleep(Number.MAX_SAFE_INTEGER);
  expect(await failureMessage(advanceUntilSettled(clock, never, 1000, 3))).toMatch(
    /still pending after 3 rounds.*\[9007199254740991\]/u,
  );
});

test('advanceUntilSettled returns the work once the clock reaches its timer', async () => {
  const clock = new FakeClock();
  expect(await advanceUntilSettled(clock, clock.sleep(2500), 1000, 10)).toBe(true);
});

test('advanceUntilSettled returns work that the last allowed advance settles', async () => {
  const clock = new FakeClock();
  expect(await advanceUntilSettled(clock, clock.sleep(3000), 1000, 3)).toBe(true);
});

test('FakeSpawn records the options each command was spawned with', () => {
  const fake = new FakeSpawn(new FakeClock());
  fake.spawn('git', ['fetch'], { cwd: '/repo', processGroup: true });
  expect(fake.calls[0]?.options).toEqual({ cwd: '/repo', processGroup: true });
});

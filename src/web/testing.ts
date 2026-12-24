/** Test support for the web pages: a pairing with one paired browser, and requests to the pages. */
import { createGuessLimit } from '../pairing/guess-limit';
import { createPairingStore } from '../pairing/store';
import type { PairingGate } from './http';

export const TEST_PORT = 8470;
export const TEST_ORIGIN = 'https://hugi.example.ts.net';

export type TestPairing = PairingGate & {
  /** The `Cookie` header of a browser that is already paired. */
  readonly cookie: string;
  /** Move the clock on. */
  readonly pass: (ms: number) => void;
};

/** A pairing whose files are in `dir`, on a clock that starts at the real time and only `pass` moves. */
export async function testPairing(dir: string): Promise<TestPairing> {
  let now = Date.now();
  const store = createPairingStore(dir, { now: () => new Date(now), warn: () => undefined });
  const paired = await store.redeem((await store.createCode()).code, 'Safari on iPhone');
  return {
    cookie: `hugi=${paired?.token}`,
    limit: createGuessLimit(() => now),
    pass: (ms) => {
      now += ms;
    },
    store,
  };
}

/** A request to the pages, from this Mac unless `host` says otherwise. */
export function pageRequest(
  path: string,
  init: {
    readonly method?: string;
    readonly host?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
  } = {},
): Request {
  return new Request(`http://127.0.0.1:${TEST_PORT}${path}`, {
    ...(init.body === undefined ? {} : { body: init.body }),
    headers: { host: init.host ?? `127.0.0.1:${TEST_PORT}`, ...init.headers },
    method: init.method ?? 'GET',
  });
}

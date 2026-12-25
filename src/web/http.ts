/**
 * How Hugi's pages answer a request (docs/reference/run-page.md). The Host check comes first, then
 * the pairing: a browser that is not paired gets the pairing page at every path but the script's, so
 * what it gets says nothing about a run. Only a paired browser's request reaches the path, the
 * method, and last the runs, so a path that is not a page's is answered before any run is read.
 */
import { messageOf } from '../errors';
import { browserNameOf } from '../pairing/browser-name';
import { readCode } from '../pairing/code';
import type { GuessLimit } from '../pairing/guess-limit';
import { BROWSER_IDLE_MS } from '../pairing/store';
import type { PairingStore } from '../pairing/store';
import { RUN_DIRECTORY_NAME } from '../runs/store';
import { renderHome } from './home';
import { outputSection } from './live-page';
import type { OutputView } from './live-page';
import {
  renderBusy,
  renderNotFound,
  renderPart,
  renderUnexpectedError,
  renderWrongHost,
  renderWrongMethod,
  SCRIPT_PATH,
  scriptText,
  STYLES_PATH,
  stylesText,
} from './page';
import type { RenderedPage } from './page';
import { renderPairingPage } from './pairing-page';
import type { RunPageData } from './run-data';
import { listQueryOf, readRunList } from './run-list';
import { renderRunPage, renderRuns } from './run-page';
import type { Search } from './search';
import type { View } from './view';

/**
 * A page loads its script, styles, and updates from Hugi and nothing from elsewhere. No inline
 * script runs, so text from a log cannot run as one; a style attribute places what is drawn.
 */
export const CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

/** The pairing page carries its styles, and makes no request but the one its form sends. */
const PAIRING_HEADERS = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  // Under `no-referrer` a browser sends the form with `Origin: null`, which is refused.
  'Referrer-Policy': 'same-origin',
};

const ALLOWED_METHODS = 'GET, HEAD';
const ALLOWED_UNPAIRED_METHODS = 'GET, HEAD, POST';

/** Where `hugi pair` sends a person. A paired browser goes on from there to home. */
export const PAIRING_PATH = '/pair';

const HOME_PATH = '/';
const RUNS_PATH = '/runs';
const OUTPUT_SUFFIX = '/output';

/** Seconds after which a browser may repeat a search that was one too many. */
const BUSY_RETRY_SECONDS = 5;

/**
 * The names of the cookie that holds a browser's token. A browser takes a `__Host-` cookie only
 * over HTTPS and only from this host, so that is the one an HTTPS address gets.
 */
const SECURE_COOKIE = '__Host-hugi';
const PLAIN_COOKIE = 'hugi';

/** Who may see the pages, and how many wrong codes were tried. */
export type PairingGate = { readonly store: PairingStore; readonly limit: GuessLimit };

/** What answering a request needs. */
export type RunPageContext = {
  /** The port the page listens on, which a loopback `Host` must name. */
  readonly port: number;
  /** `web.url`, whose host (with its port, if any) a `Host` may also name. */
  readonly origin: string;
  readonly pairing: PairingGate;
  /** Read a run whose id has a run directory's form. */
  readonly loadRun: (runId: string) => Promise<RunPageData>;
  /** What the pages are drawn from, as it is now. */
  readonly readView: () => Promise<View>;
  readonly search: Search;
  /** The current step's output of the active run; undefined for any other run. */
  readonly readOutput: (runId: string) => Promise<OutputView | undefined>;
  readonly now: () => Date;
  readonly log: Readonly<Record<'error' | 'info' | 'warn', (message: string) => void>>;
};

/** The `Host` values the page answers: the loopback names with its port, and the url's host. */
export function allowedHosts(port: number, origin: string): ReadonlySet<string> {
  return new Set([`127.0.0.1:${port}`, `localhost:${port}`, new URL(origin).host.toLowerCase()]);
}

/** The run id a path names, or undefined when the path is not a run page's. */
export function runIdOfPath(pathname: string): string | undefined {
  const match = /^\/runs\/(?<id>[^/]+)$/u.exec(pathname);
  const id = match?.groups?.id;
  return id !== undefined && RUN_DIRECTORY_NAME.test(id) ? id : undefined;
}

/** The run whose live output a path names. */
function outputOfPath(pathname: string): string | undefined {
  return pathname.endsWith(OUTPUT_SUFFIX)
    ? runIdOfPath(pathname.slice(0, -OUTPUT_SUFFIX.length))
    : undefined;
}

function respond(page: RenderedPage, method: string, extra: Record<string, string> = {}): Response {
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': CONTENT_SECURITY_POLICY,
    'Content-Type': 'text/html; charset=utf-8',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  };
  return new Response(method === 'HEAD' ? null : page.html, { headers, status: page.status });
}

/** One of the files the pages load. Pages name it with its version, so a browser may keep it. */
function respondFile(
  type: 'css' | 'javascript',
  text: string,
  method: string,
  extra: Record<string, string> = {},
): Response {
  return new Response(method === 'HEAD' ? null : text, {
    headers: {
      'Cache-Control': 'private, max-age=31536000, immutable',
      'Content-Type': `text/${type}; charset=utf-8`,
      'X-Content-Type-Options': 'nosniff',
      ...extra,
    },
  });
}

/** The request's path, or `''` when its url does not parse (as a `CONNECT` target may not). */
function pathnameOf(request: Request): string {
  return URL.parse(request.url)?.pathname ?? '';
}

/** The origins the pairing form is accepted from: the addresses the page itself is served at. */
function ownOrigins({ origin, port }: RunPageContext): readonly string[] {
  return [origin, `http://127.0.0.1:${port}`, `http://localhost:${port}`];
}

type SessionCookie = { readonly name: string; readonly token: string };

function sessionCookies(request: Request): SessionCookie[] {
  return (request.headers.get('cookie') ?? '').split(';').flatMap((pair) => {
    const [name = '', token = ''] = pair.trim().split('=', 2);
    return name === SECURE_COOKIE || name === PLAIN_COOKIE ? [{ name, token }] : [];
  });
}

/** `SameSite=Lax`, not `Strict`: a Details link on github.com must arrive with the cookie. */
function setCookie({ name, token }: SessionCookie): Record<string, string> {
  const secure = name === SECURE_COOKIE ? '; Secure' : '';
  return {
    'Set-Cookie': `${name}=${token}; Path=/; Max-Age=${BROWSER_IDLE_MS / 1000}; HttpOnly; SameSite=Lax${secure}`,
  };
}

/** The headers a paired browser's answer adds, or undefined when the request has no paired browser. */
async function pairedHeaders(
  request: Request,
  { pairing }: RunPageContext,
): Promise<Record<string, string> | undefined> {
  for (const cookie of sessionCookies(request)) {
    // oxlint-disable-next-line no-await-in-loop -- a browser sends one or two, and the first that is paired decides
    const browser = await pairing.store.browserOf(cookie.token);
    if (browser !== undefined) {
      return browser.renewed ? setCookie(cookie) : {};
    }
  }
  return undefined;
}

function redirect(location: string, extra: Record<string, string>): Response {
  return new Response(null, {
    headers: { 'Cache-Control': 'no-store', Location: location, ...extra },
    status: 303,
  });
}

/** The pairing page while codes are stopped. */
async function answerStopped(method: string, context: RunPageContext): Promise<Response> {
  const seconds = Math.max(1, Math.ceil(context.pairing.limit.stoppedForMs() / 1000));
  return respond(await renderPairingPage(429, { kind: 'stopped' }), method, {
    ...PAIRING_HEADERS,
    'Retry-After': String(seconds),
  });
}

/** Try the code a form sent, and send a browser it pairs back to the address the form was at. */
async function answerCode(request: Request, context: RunPageContext): Promise<Response> {
  const { limit, store } = context.pairing;
  const origin = ownOrigins(context).find((own) => own === request.headers.get('origin'));
  if (origin === undefined) {
    return respond(await renderPairingPage(403), request.method, PAIRING_HEADERS);
  }
  const typed = new URLSearchParams(await request.text()).get('code') ?? '';
  const code = readCode(typed);
  const name = browserNameOf(request.headers.get('user-agent') ?? '');
  const attempt = await limit.attempt(async () =>
    code === undefined ? undefined : store.redeem(code, name),
  );
  if (attempt.kind === 'stopped') {
    if (attempt.now) {
      context.log.warn('Stopped pairing for 10 minutes after 10 wrong codes.');
    }
    return answerStopped(request.method, context);
  }
  if (attempt.kind === 'wrong') {
    const page = await renderPairingPage(403, { kind: 'wrong', typed });
    return respond(page, request.method, PAIRING_HEADERS);
  }
  const { id, token } = attempt.value;
  context.log.info(`Paired ${name} (${id}).`);
  const { pathname, search } = new URL(request.url);
  const cookie = origin.startsWith('https:') ? SECURE_COOKIE : PLAIN_COOKIE;
  // The origin is spelled out, because a path such as `//host/` alone would name another site.
  return redirect(`${origin}${pathname}${search}`, setCookie({ name: cookie, token }));
}

const isRead = (method: string) => method === 'GET' || method === 'HEAD';

/**
 * What a browser that is not paired gets. Nothing here may depend on the path, but for the script,
 * which is the same for everyone.
 */
async function answerUnpaired(request: Request, context: RunPageContext): Promise<Response> {
  const { method } = request;
  if (isRead(method) && pathnameOf(request) === SCRIPT_PATH) {
    return respondFile('javascript', scriptText, method);
  }
  if (!isRead(method) && method !== 'POST') {
    return respond(renderWrongMethod(), method, { Allow: ALLOWED_UNPAIRED_METHODS });
  }
  if (context.pairing.limit.stoppedForMs() > 0) {
    return answerStopped(method, context);
  }
  return method === 'POST'
    ? answerCode(request, context)
    : respond(await renderPairingPage(403), method, PAIRING_HEADERS);
}

/** A page with runs on it: home, the run list, or the run `runId`. */
async function answerRuns(
  request: Request,
  context: RunPageContext,
  runId: string | undefined,
  paired: Record<string, string>,
): Promise<Response> {
  const { method } = request;
  const view = await context.readView();
  const query = listQueryOf(new URL(request.url).searchParams);
  const list = await readRunList(view.runs, query, context.search, request.signal);
  if (list === 'busy') {
    return respond(renderBusy(), method, { 'Retry-After': String(BUSY_RETRY_SECONDS), ...paired });
  }
  if (list === 'left') {
    // Nobody is there to read an answer.
    return new Response(null, { status: 499 });
  }
  if (runId !== undefined) {
    return respond(renderRunPage(view, list, await context.loadRun(runId)), method, paired);
  }
  const [first] = list.runs;
  const run = first === undefined ? undefined : await context.loadRun(first.runId);
  return respond(renderRuns(view, list, run), method, paired);
}

/** What a paired browser gets; `paired` are the headers that keep it paired. */
async function answerPaired(
  request: Request,
  context: RunPageContext,
  paired: Record<string, string>,
): Promise<Response> {
  const { method } = request;
  const pathname = pathnameOf(request);
  const runId = runIdOfPath(pathname);
  const outputOf = outputOfPath(pathname);
  const isFile = pathname === SCRIPT_PATH || pathname === STYLES_PATH;
  const isPage =
    pathname === HOME_PATH ||
    pathname === PAIRING_PATH ||
    pathname === RUNS_PATH ||
    runId !== undefined;
  if (!isFile && !isPage && outputOf === undefined) {
    return respond(renderNotFound(), method, paired);
  }
  if (method === 'POST' && isPage) {
    // A second tab that still showed the pairing page. Its code stays unused.
    return redirect(`${pathname}${URL.parse(request.url)?.search ?? ''}`, paired);
  }
  if (!isRead(method)) {
    return respond(renderWrongMethod(), method, { Allow: ALLOWED_METHODS, ...paired });
  }
  if (outputOf !== undefined) {
    const output = await context.readOutput(outputOf);
    const part =
      output === undefined ? renderNotFound() : renderPart(outputSection(outputOf, output));
    return respond(part, method, paired);
  }
  switch (pathname) {
    case SCRIPT_PATH: {
      return respondFile('javascript', scriptText, method, paired);
    }
    case STYLES_PATH: {
      return respondFile('css', await stylesText(), method, paired);
    }
    case PAIRING_PATH: {
      return redirect(HOME_PATH, paired);
    }
    case HOME_PATH: {
      return respond(renderHome(await context.readView()), method, paired);
    }
    default: {
      return answerRuns(request, context, runId, paired);
    }
  }
}

async function answer(request: Request, context: RunPageContext): Promise<Response> {
  const { method } = request;
  // The Host is checked before the url is parsed: a missing or malformed Host is simply not allowed.
  const host = (request.headers.get('host') ?? '').toLowerCase();
  if (!allowedHosts(context.port, context.origin).has(host)) {
    return respond(renderWrongHost(), method);
  }
  const paired = await pairedHeaders(request, context);
  if (paired === undefined) {
    return answerUnpaired(request, context);
  }
  return answerPaired(request, context, paired);
}

/**
 * Answer one request. An unexpected error is logged and answered `500` with no detail, so it
 * never reaches the page or the loop.
 */
export async function answerRunPageRequest(
  request: Request,
  context: RunPageContext,
): Promise<Response> {
  try {
    return await answer(request, context);
  } catch (error) {
    context.log.error(
      `The run page could not answer ${request.method} ${pathnameOf(request)}: ${messageOf(error)}`,
    );
    return respond(renderUnexpectedError(), request.method);
  }
}

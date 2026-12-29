/**
 * How Hugi's pages answer a request (docs/reference/run-page.md). The Host check comes first, then
 * the pairing: a browser that is not paired gets the pairing page at every path but the script's, so
 * what it gets says nothing about a run. Only a paired browser's request reaches the path, the
 * method, and last the runs, so a path that is not a page's is answered before any run is read. A
 * control acts only on a POST from one of Hugi's own pages.
 */
import { messageOf } from '../errors';
import type { EvidenceReader } from '../failure/evidence';
import type { ProblemsReader, ReadProblems } from '../failure/problem-reader';
import { ERROR_ID } from '../failure/problems';
import type { Problem } from '../failure/problems';
import { NOTE_LIMIT, noteTextOf } from '../notes/store';
import type { NoteStore } from '../notes/store';
import { browserNameOf } from '../pairing/browser-name';
import { readCode } from '../pairing/code';
import type { GuessLimit } from '../pairing/guess-limit';
import { BROWSER_IDLE_MS } from '../pairing/store';
import type { PairedBrowser, PairingStore } from '../pairing/store';
import type { RunRecord } from '../runs/record';
import { RUN_DIRECTORY_NAME } from '../runs/store';
import type { ControlRequests } from './control-requests';
import { renderHome } from './home';
import { outputSection } from './live-page';
import type { OutputView } from './live-page';
import type { LogText } from './log-text';
import {
  renderBusy,
  renderLostNote,
  renderNotFound,
  renderOtherOrigin,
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
import {
  firstProblem,
  problemQueryOf,
  PROBLEMS_PATH,
  renderProblem,
  renderProblems,
  renderProblemsReading,
} from './problems';
import type { NoteDraft, ProblemData } from './problems';
import { readExcerpt } from './run-data';
import type { RunPageData } from './run-data';
import { listQueryOf, newestRuns, readRunList } from './run-list';
import { renderRunPage, renderRuns } from './run-page';
import type { Search } from './search';
import { activeRun } from './view';
import type { ControlProblem, View } from './view';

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
};

const ALLOWED_METHODS = 'GET, HEAD';
/** What the addresses of the controls take, and every address of a browser that is not paired. */
const ALLOWED_WITH_POST = 'GET, HEAD, POST';

/** Where `hugi pair` sends a person. A paired browser goes on from there to home. */
export const PAIRING_PATH = '/pair';

const HOME_PATH = '/';
const RUNS_PATH = '/runs';
const OUTPUT_SUFFIX = '/output';
const CANCEL_SUFFIX = '/cancel';
const AGAIN_SUFFIX = '/again';
const NOTE_SUFFIX = '/note';

/** The most problems that a failed run's page links to. */
const MOST_LINKED = 3;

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
  /** What is known of the cause of a failed run, among every run, newest first. */
  readonly readEvidence: EvidenceReader['read'];
  readonly problems: ProblemsReader;
  readonly notes: NoteStore;
  /** The log of a run's step, as its page shows it. */
  readonly readLog: (runId: string, log: string) => Promise<LogText | undefined>;
  /** What the pages are drawn from, as it is now. */
  readonly readView: () => Promise<View>;
  readonly controls: ControlRequests;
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

/** The run of a path below its page, such as its live output's. */
function runIdBefore(suffix: string, pathname: string): string | undefined {
  return pathname.endsWith(suffix) ? runIdOfPath(pathname.slice(0, -suffix.length)) : undefined;
}

/** A control of a run: the address its form sends to. */
type Control = { readonly kind: 'again' | 'cancel'; readonly runId: string };

function controlOfPath(pathname: string): Control | undefined {
  const canceled = runIdBefore(CANCEL_SUFFIX, pathname);
  if (canceled !== undefined) {
    return { kind: 'cancel', runId: canceled };
  }
  const again = runIdBefore(AGAIN_SUFFIX, pathname);
  return again === undefined ? undefined : { kind: 'again', runId: again };
}

/** The ID that the path of a problem names, or undefined when it is not one's. */
function problemIdOfPath(pathname: string): string | undefined {
  const id = pathname.startsWith(`${PROBLEMS_PATH}/`)
    ? pathname.slice(PROBLEMS_PATH.length + 1)
    : '';
  return ERROR_ID.test(id) ? id : undefined;
}

function respond(page: RenderedPage, method: string, extra: Record<string, string> = {}): Response {
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store',
    'Content-Security-Policy': CONTENT_SECURITY_POLICY,
    'Content-Type': 'text/html; charset=utf-8',
    // Under `no-referrer` a browser sends a form with `Origin: null`, which is refused.
    'Referrer-Policy': 'same-origin',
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

/** The origin a form came from, if it is one of the addresses the pages are served at. */
function ownOriginOf(request: Request, { origin, port }: RunPageContext): string | undefined {
  const own = [origin, `http://127.0.0.1:${port}`, `http://localhost:${port}`];
  return own.find((each) => each === request.headers.get('origin'));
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

/** The paired browser that sent a request, and the headers that keep it paired. */
type Paired = {
  readonly browser: PairedBrowser;
  readonly headers: Record<string, string>;
};

/** The request's paired browser, or undefined when it has none. */
async function pairedOf(
  request: Request,
  { pairing }: RunPageContext,
): Promise<Paired | undefined> {
  for (const cookie of sessionCookies(request)) {
    // oxlint-disable-next-line no-await-in-loop -- a browser sends one or two, and the first that is paired decides
    const browser = await pairing.store.browserOf(cookie.token);
    if (browser !== undefined) {
      return { browser, headers: browser.renewed ? setCookie(cookie) : {} };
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
  const origin = ownOriginOf(request, context);
  if (origin === undefined) {
    return respond(await renderPairingPage(403), request.method, PAIRING_HEADERS);
  }
  const typed = new URLSearchParams(await request.text()).get('code');
  if (typed === null) {
    // A control of a page that was paired when it loaded. Nobody tried a code.
    return respond(await renderPairingPage(403), request.method, PAIRING_HEADERS);
  }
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
    return respond(renderWrongMethod(), method, { Allow: ALLOWED_WITH_POST });
  }
  if (context.pairing.limit.stoppedForMs() > 0) {
    return answerStopped(method, context);
  }
  return method === 'POST'
    ? answerCode(request, context)
    : respond(await renderPairingPage(403), method, PAIRING_HEADERS);
}

/** The run of a page's data, when it has a usable record. */
const recordOf = (data: RunPageData | undefined): RunRecord | undefined =>
  data?.kind === 'finished' || data?.kind === 'running' ? data.record : undefined;

/** A run to show with everything its page says: for a failed one, what is known of the cause too. */
async function loadExplained(
  context: RunPageContext,
  runId: string,
  runs: readonly RunRecord[],
): Promise<RunPageData> {
  const run = await context.loadRun(runId);
  if (run.kind !== 'finished') {
    return run;
  }
  const [evidence, problems] = await Promise.all([
    context.readEvidence(run.record, runs),
    run.record.verdict === 'fail' ? context.problems.read(runs) : undefined,
  ]);
  const shared =
    problems === undefined || problems === 'reading'
      ? []
      : problems.problems.filter(
          (each) => each.runs.length > 1 && each.runs.some((other) => other.run.runId === runId),
        );
  return {
    ...run,
    address: `${context.origin}${RUNS_PATH}/${runId}`,
    problems: shared.slice(0, MOST_LINKED),
    ...(evidence === undefined ? {} : { evidence }),
  };
}

/** The run list, or the run `runId` beside it. */
async function answerRuns(
  request: Request,
  context: RunPageContext,
  runId: string | undefined,
  { browser, headers: paired }: Paired,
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
  const shown = runId ?? list.runs[0]?.runId;
  const run = shown === undefined ? undefined : await loadExplained(context, shown, view.runs);
  const controls = await context.controls.read(recordOf(run), browser.id);
  const page =
    runId !== undefined && run !== undefined
      ? renderRunPage({ ...view, controls }, list, run)
      : renderRuns({ ...view, controls }, list, run);
  return respond(page, method, paired);
}

/** What a request that a control refused is answered with. The page says why. */
function refusalOf(
  problem: ControlProblem | undefined,
  now: Date,
): { readonly status: number; readonly headers: Record<string, string> } {
  if (problem?.kind === 'rate-limited') {
    const seconds = Math.max(1, Math.ceil((problem.until.getTime() - now.getTime()) / 1000));
    return { headers: { 'Retry-After': String(seconds) }, status: 503 };
  }
  return { headers: {}, status: problem?.kind === 'failed' ? 502 : 409 };
}

/** Do what a control of a run asks, and send the browser to the run's page, or say why not. */
async function answerControl(
  request: Request,
  context: RunPageContext,
  { kind, runId }: Control,
  { browser, headers }: Paired,
): Promise<Response> {
  const { method } = request;
  const { controls, now } = context;
  if (new URLSearchParams(await request.text()).has('code')) {
    // A second tab that still showed the pairing page at this address. It asks for nothing else.
    return redirect(`/runs/${runId}`, headers);
  }
  if (ownOriginOf(request, context) === undefined) {
    return respond(renderOtherOrigin(), method, headers);
  }
  const before = recordOf(await context.loadRun(runId));
  const by = {
    askedAt: now().toISOString(),
    browser: { id: browser.id, name: browser.name },
  };
  let problem: ControlProblem | undefined;
  if (before !== undefined && kind === 'cancel') {
    problem = controls.cancel(before, by);
  } else if (before?.state === 'finished') {
    problem = await controls.runAgain(before, by);
  } else if (before !== undefined) {
    problem = { kind: 'refused', why: { kind: 'running' } };
  }
  if (before !== undefined && problem === undefined) {
    return redirect(`/runs/${runId}`, headers);
  }
  const view = await context.readView();
  const run = await loadExplained(context, runId, view.runs);
  if (run.kind === 'not-found') {
    return respond(renderNotFound(), method, headers);
  }
  const said = await controls.read(recordOf(run), browser.id);
  const refusal = refusalOf(problem, now());
  const page = renderRunPage(
    { ...view, controls: { ...said, ...(problem === undefined ? {} : { problem }) } },
    newestRuns(view.runs),
    run,
  );
  return respond({ ...page, status: refusal.status }, method, { ...refusal.headers, ...headers });
}

/** What the page of a problem reads for it alone. */
async function loadProblem(context: RunPageContext, problem: Problem): Promise<ProblemData> {
  const [excerpt, note] = await Promise.all([
    readExcerpt(problem, context.readLog),
    context.notes.read(problem.errors),
  ]);
  return { excerpt, note, problem };
}

/** The list of problems, or the one that has the error `id` beside it. */
async function answerProblems(
  request: Request,
  context: RunPageContext,
  id: string | undefined,
): Promise<RenderedPage> {
  const view = await context.readView();
  const query = problemQueryOf(new URL(request.url).searchParams);
  const read = await context.problems.read(view.runs);
  if (read === undefined) {
    return renderUnexpectedError();
  }
  if (read === 'reading') {
    return renderProblemsReading(view, id, query);
  }
  if (id === undefined) {
    const first = firstProblem(view, read, query);
    return renderProblems(view, read, query, first && (await loadProblem(context, first)));
  }
  const problem = read.byError.get(id);
  return problem === undefined
    ? renderNotFound()
    : renderProblem(view, read, query, await loadProblem(context, problem));
}

/** Save the note that a form sent for the error `id`, and send the browser to its problem. */
async function answerNote(
  request: Request,
  context: RunPageContext,
  id: string,
  { browser, headers }: Paired,
): Promise<Response> {
  const { method } = request;
  const { log, notes } = context;
  const form = new URLSearchParams(await request.text());
  const sent = form.get('note');
  if (form.has('code') || sent === null) {
    // A second tab that still showed the pairing page at this address. It has no note to save.
    return redirect(`${PROBLEMS_PATH}/${id}`, headers);
  }
  if (ownOriginOf(request, context) === undefined) {
    return respond(renderOtherOrigin(), method, headers);
  }
  const text = noteTextOf(sent);
  const view = await context.readView();
  // However long the reading takes: an answer that Hugi is still reading would lose the text.
  const read: ReadProblems = await context.problems.readWhole(view.runs);
  const problem = read.byError.get(id);
  if (problem === undefined) {
    return respond(renderLostNote(text), method, headers);
  }
  const refuse = async (status: number, why: NoteDraft['why']) => {
    const data = await loadProblem(context, problem);
    const page = renderProblem(
      view,
      read,
      { all: false },
      { ...data, draft: { error: id, text, why } },
    );
    return respond({ ...page, status }, method, headers);
  };
  if (text.length > NOTE_LIMIT) {
    return refuse(413, 'too-long');
  }
  try {
    await notes.save(id, text, { id: browser.id, name: browser.name });
  } catch (error) {
    log.error(`Could not save the note on problem ${id}: ${messageOf(error)}`);
    return refuse(500, 'failed');
  }
  log.info(
    `${browser.name} (${browser.id}) ${text === '' ? 'removed' : 'saved'} the note on problem ${id}.`,
  );
  return redirect(`${PROBLEMS_PATH}/${problem.id}`, headers);
}

/** Home, with a control for the active run. */
async function answerHome(context: RunPageContext, { browser }: Paired): Promise<RenderedPage> {
  const view = await context.readView();
  const controls = await context.controls.read(activeRun(view), browser.id);
  return renderHome({ ...view, controls });
}

/** What a paired browser gets. */
async function answerPaired(
  request: Request,
  context: RunPageContext,
  by: Paired,
): Promise<Response> {
  const { method } = request;
  const { headers: paired } = by;
  const pathname = pathnameOf(request);
  const runId = runIdOfPath(pathname);
  const outputOf = runIdBefore(OUTPUT_SUFFIX, pathname);
  const control = controlOfPath(pathname);
  const problemId = problemIdOfPath(pathname);
  const noteOf = pathname.endsWith(NOTE_SUFFIX)
    ? problemIdOfPath(pathname.slice(0, -NOTE_SUFFIX.length))
    : undefined;
  const isFile = pathname === SCRIPT_PATH || pathname === STYLES_PATH;
  const isPage =
    pathname === HOME_PATH ||
    pathname === PAIRING_PATH ||
    pathname === RUNS_PATH ||
    pathname === PROBLEMS_PATH ||
    problemId !== undefined ||
    runId !== undefined;
  const isAction = control !== undefined || noteOf !== undefined;
  if (!isFile && !isPage && outputOf === undefined && !isAction) {
    return respond(renderNotFound(), method, paired);
  }
  if (control !== undefined) {
    if (method === 'POST') {
      return answerControl(request, context, control, by);
    }
    return isRead(method)
      ? redirect(`/runs/${control.runId}`, paired)
      : respond(renderWrongMethod(), method, { Allow: ALLOWED_WITH_POST, ...paired });
  }
  if (noteOf !== undefined) {
    if (method === 'POST') {
      return answerNote(request, context, noteOf, by);
    }
    return isRead(method)
      ? redirect(`${PROBLEMS_PATH}/${noteOf}`, paired)
      : respond(renderWrongMethod(), method, { Allow: ALLOWED_WITH_POST, ...paired });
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
  if (pathname === PROBLEMS_PATH || problemId !== undefined) {
    return respond(await answerProblems(request, context, problemId), method, paired);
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
      return respond(await answerHome(context, by), method, paired);
    }
    default: {
      return answerRuns(request, context, runId, by);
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
  const paired = await pairedOf(request, context);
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

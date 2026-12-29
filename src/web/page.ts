import boot from './assets/boot.svg' with { type: 'text' };
/** What every dashboard page shares: the document, its script and styles, and the header. */
import script from './assets/hugi.js' with { type: 'text' };
import { fontFaces } from './fonts';
import { html, SafeHtml } from './html';
import type { HtmlValue } from './html';
import type { HostNow, View } from './view';

import styles from './assets/hugi.css' with { type: 'text' };

/** A page to answer with. */
export type RenderedPage = {
  readonly status: number;
  readonly html: string;
};

/** The pages' script, for everyone, and their styles, for a paired browser. */
export const SCRIPT_PATH = '/hugi.js';
export const STYLES_PATH = '/hugi.css';

/** How often a page that changes reloads in a browser that runs no script. */
export const RELOAD_SECONDS = 30;

export const scriptText = script;

/** The styles with the fonts they use inside, so a page asks for one file. */
export async function stylesText(): Promise<string> {
  return `${await fontFaces()}\n${styles}`;
}

/** A path with its content's hash, so a browser may keep the file until Hugi changes it. */
const versioned = (path: string, content: string) =>
  `${path}?v=${new Bun.CryptoHasher('sha256').update(content).digest('hex').slice(0, 12)}`;

const SCRIPT_URL = versioned(SCRIPT_PATH, scriptText);
const STYLES_URL = versioned(STYLES_PATH, styles);

/** The tag that loads the script. */
export const SCRIPT_TAG = html`<script src="${SCRIPT_URL}" defer></script>`;

export const BOOT = new SafeHtml(boot);

/** The runner on the track: the boot without the shadow it casts on the ground. */
export const RUNNER = new SafeHtml(boot.replace(/<ellipse cx="79"[^>]*>(?:<\/ellipse>)?/u, ''));

function hostWords({ load, reading }: HostNow): { readonly tone: string; readonly words: string } {
  if (reading === 'saturated') {
    return { tone: 'busy', words: 'Mac is busy' };
  }
  return load === undefined && reading === 'unknown'
    ? { tone: 'busy', words: 'Load unknown' }
    : { tone: '', words: 'Mac is quiet' };
}

function headerOf(view: View, current: PageParts['current'], live: boolean): SafeHtml {
  const { tone, words } = hostWords(view.host);
  const mark = (page: string) => page === current && new SafeHtml('aria-current="page"');
  return html`<header class="top">
    <a class="brand" href="/">${BOOT}<span>Hugi</span></a>
    <nav aria-label="Main">
      <a href="/" ${mark('now')}>Now</a>
      <a href="/runs" ${mark('runs')}>Runs</a>
      <a href="/problems" ${mark('problems')}>Problems</a>
    </nav>
    <p class="host ${tone}" id="host" ${live && LIVE}>
      <b>${words}</b
      ><span>${view.host.load === undefined ? '' : `load ${view.host.load.toFixed(1)}`}</span>
    </p>
  </header>`;
}

/** Marks a region, which needs an id, that the script keeps current. */
export const LIVE = new SafeHtml('data-live');

export type PageParts = {
  readonly title: string;
  readonly current: 'now' | 'runs' | 'problems';
  readonly body: HtmlValue;
  /** The address the script asks again for the page's live regions; absent on a page that stays. */
  readonly refresh?: string;
  /**
   * False on a page that a browser with no script does not reload, though the script keeps it
   * current: a reload would clear what someone is typing.
   */
  readonly reloads?: false;
  /** True on a page that another one replaces when the run ends: the script then loads it whole. */
  readonly ends?: true;
};

/** A whole dashboard page. */
export function renderPage(
  view: View,
  { body, current, ends, refresh, reloads, title }: PageParts,
): RenderedPage {
  const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  const live = refresh !== undefined;
  return {
    html: html`<!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <title>${title}</title>
          <link rel="stylesheet" href="${STYLES_URL}" />
          ${SCRIPT_TAG}
          ${live && reloads !== false && html`<noscript><meta http-equiv="refresh" content="${RELOAD_SECONDS}" /></noscript>`}
        </head>
        <body>
          <div
            class="page"
            data-now="${view.now.getTime()}"
            data-zone="${zone}"
            ${live && html`data-refresh="${refresh}"`}
            ${ends && new SafeHtml('data-ends')}
          >
            ${headerOf(view, current, live)} ${body}
          </div>
          ${
            live &&
            html`<template id="lost"
              ><div class="notice" role="status">
                <p><b></b> This page shows the last thing it heard. A run may still be going.</p>
                <button type="button" class="ghostbtn">Try now</button>
              </div></template
            >`
          }
        </body>
      </html> `.markup,
    status: 200,
  };
}

/** The styles of a message page. It has its own, because a browser that is not paired can get one. */
const MESSAGE_STYLE = new SafeHtml(`
:root { color-scheme: dark; }
body { margin: 0; padding: 48px 24px; font: 400 17px/1.5 system-ui, sans-serif; color: #fff6e9; background: #251d32; }
main { max-width: 40rem; margin: 0 auto; }
h1 { margin: 0 0 12px; font-size: 34px; line-height: 1.15; }
p { margin: 0 0 14px; overflow-wrap: anywhere; }
a { color: #ffab88; }
code, pre { font-family: ui-monospace, monospace; font-size: 0.9em; color: #a7ead6; }
pre { padding: 14px 16px; border-radius: 10px; background: #17121f; white-space: pre-wrap; overflow-wrap: anywhere; }
`);

/** A page with a heading and a few sentences, for every answer that is not a page of the dashboard. */
export function messagePage(status: number, heading: string, lede: HtmlValue): RenderedPage {
  return {
    html: html`<!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <title>${heading}</title>
          <style>
            ${MESSAGE_STYLE}
          </style>
        </head>
        <body>
          <main>
            <h1>${heading}</h1>
            ${lede}
          </main>
        </body>
      </html> `.markup,
    status,
  };
}

export function renderNotFound(): RenderedPage {
  return messagePage(
    404,
    'Nothing here',
    html`<p>
        Hugi has no page at this address. It deletes old runs, so a Details link stops working once
        its run is gone.
      </p>
      <p><a href="/runs">See the runs it has</a></p>`,
  );
}

/** A part of a page, which the script reads to bring its own up to date. */
export function renderPart(part: SafeHtml): RenderedPage {
  return {
    html: html`<!doctype html>
      <title>Hugi</title>
      ${part}`.markup,
    status: 200,
  };
}

/** A note that someone typed for a problem that is gone. The text is there to copy. */
export function renderLostNote(text: string): RenderedPage {
  return messagePage(
    404,
    'This problem is gone',
    html`<p>
        Hugi deleted the last run that had it, so your note was not saved. This is what you wrote:
      </p>
      <pre>${text}</pre>
      <p><a href="/problems">See the problems it has</a></p>`,
  );
}

export function renderBusy(): RenderedPage {
  return messagePage(
    503,
    'Too many searches',
    html`<p>Other searches are still running. Reload this page in a few seconds.</p>`,
  );
}

/** A method other than GET or HEAD. */
export function renderWrongMethod(): RenderedPage {
  return messagePage(
    405,
    'This page can only be read',
    html`<p>Hugi answers GET and HEAD requests here.</p>`,
  );
}

/** A control's form that did not come from one of Hugi's pages. */
export function renderOtherOrigin(): RenderedPage {
  return messagePage(
    403,
    'This did not come from Hugi',
    html`<p>Another page sent this request, so Hugi did nothing.</p>
      <p><a href="/">Open Hugi</a></p>`,
  );
}

/** A request whose Host the page does not answer for. */
export function renderWrongHost(): RenderedPage {
  return messagePage(
    421,
    'This server does not answer for that host',
    html`<p>Open Hugi at the address that <code>hugi pair</code> prints.</p>`,
  );
}

/** An unexpected error: no detail, which is in the service log instead. */
export function renderUnexpectedError(): RenderedPage {
  return messagePage(
    500,
    'Something went wrong',
    html`<p>Hugi could not show this page. The service log has the error.</p>`,
  );
}

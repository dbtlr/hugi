/**
 * The page an unpaired browser gets at every address (docs/reference/run-page.md). It says nothing
 * about the address. Its form has no `action`, so the browser sends the code to the address it is
 * at and goes on from there. The script only stops a second send, so the page works without it.
 */
import boot from './assets/boot.svg' with { type: 'text' };
import scene from './assets/pairing-scene.svg' with { type: 'text' };
import { fontFaces } from './fonts';
import { html, SafeHtml } from './html';
import { SCRIPT_TAG } from './page';
import type { RenderedPage } from './page';

/** Why the page asks again, if it does. `typed` is what the person entered. */
export type PairingProblem =
  | { readonly kind: 'wrong'; readonly typed: string }
  | { readonly kind: 'stopped' };

/** The most of a wrong entry the page shows back; a code is nine characters. */
const TYPED_LENGTH = 32;

const STYLE = `
:root { color-scheme: dark; }
*, *::before { box-sizing: border-box; }
body { margin: 0; font: 400 16px/1.5 "DM Sans", system-ui, sans-serif; color: #fff6e9; background: #251d32; }
h1, p { margin: 0; }
code, input { font-family: "JetBrains Mono", ui-monospace, monospace; font-variant-ligatures: none; }
code { color: #a7ead6; font-size: 0.92em; }
svg { display: block; }
main { position: relative; display: grid; align-items: center; min-height: 100vh; padding: 48px; overflow: hidden; }
.scene { position: absolute; inset: 0; width: 100%; height: 100%; }
.card { position: relative; width: min(100%, 460px); padding: 28px 32px 30px; border-radius: 14px; background: #30253f; }
.brand { display: flex; align-items: center; gap: 8px; font: 700 26px/1 "Barlow Condensed", sans-serif; color: #ffae88; }
.brand svg { width: 64px; margin-left: -8px; }
h1 { margin: 6px 0 12px; font: 700 62px/0.95 "Barlow Condensed", sans-serif; letter-spacing: -0.02em; }
label { display: block; margin: 20px 0 6px; font-weight: 700; }
input { display: block; width: 100%; height: 62px; padding: 0 18px; border: 2px solid #cbbddc; border-radius: 10px; color: inherit; background: #17121f; font-size: 28px; letter-spacing: 0.1em; }
input[aria-invalid] { border-color: #ff9d84; }
.problem { display: grid; grid-template-columns: 22px 1fr; gap: 10px; margin-top: 10px; }
.mark { display: grid; place-items: center; width: 22px; height: 22px; margin-top: 1px; border-radius: 50%; font: 700 14px/1 "DM Sans", sans-serif; color: #251d32; background: #ff7053; }
button { width: 100%; min-height: 50px; margin: 12px 0 14px; padding: 0 20px; border: 0; border-radius: 22px; font: inherit; font-weight: 700; color: #251d32; background: #ffab88; cursor: pointer; }
button:disabled { color: #cbbddc; background: #584a65; cursor: not-allowed; }
:is(input, button):focus-visible { outline: 3px solid #fff6e9; outline-offset: 2px; }
.after { font-size: 15px; color: #e7dcf8; }
@media (max-width: 560px) {
  main { padding: 48px 16px; }
  .scene { width: calc(100% + 800px); }
  .card { padding: 24px 22px 26px; }
  h1 { font-size: 50px; }
}
`;

const COMMAND = new SafeHtml('<code>hugi&nbsp;pair</code>');

function messageOfProblem(problem: PairingProblem): SafeHtml {
  return problem.kind === 'wrong'
    ? html`That code is wrong or has expired. Run ${COMMAND} again for a new one.`
    : html`<b>Too many tries.</b> Wait 10 minutes, then run ${COMMAND} for a new code.`;
}

export async function renderPairingPage(
  status: number,
  problem?: PairingProblem,
): Promise<RenderedPage> {
  const stopped = problem?.kind === 'stopped';
  const typed = problem?.kind === 'wrong' ? problem.typed.slice(0, TYPED_LENGTH) : '';
  const invalid = new SafeHtml('aria-invalid="true" aria-describedby="problem" autofocus');
  return {
    html: html`<!doctype html>
      <html lang="en">
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1" />
          <title>Pair this browser with Hugi</title>
          <style>
            ${new SafeHtml(`${await fontFaces()}\n${STYLE}`)}
          </style>
          ${SCRIPT_TAG}
        </head>
        <body>
          <main>
            ${new SafeHtml(scene.replace('class="bg"', 'class="scene"'))}
            <form class="card" method="post" data-pairing data-once>
              <p class="brand">${new SafeHtml(boot)}<span>Hugi</span></p>
              <h1>Pair this browser</h1>
              <p>On the Mac that runs Hugi, run ${COMMAND}. Then enter the code it prints.</p>
              <label for="code">Pairing code</label>
              <input
                id="code"
                name="code"
                value="${typed}"
                autocomplete="off"
                autocapitalize="characters"
                spellcheck="false"
                required
                ${problem?.kind === 'wrong' && invalid}
                ${stopped && new SafeHtml('disabled')}
              />
              ${
                problem &&
                html`<p class="problem" id="problem" role="alert">
                  <span class="mark" aria-hidden="true">!</span
                  ><span>${messageOfProblem(problem)}</span>
                </p>`
              }
              <button ${stopped && new SafeHtml('disabled')}>Pair browser</button>
              <p class="after">
                A code works once and expires after 10 minutes. After pairing, you continue to the
                page you opened.
              </p>
            </form>
          </main>
        </body>
      </html> `.markup,
    status,
  };
}

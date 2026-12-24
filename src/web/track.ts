/** The track across home: three bands along one curve, colored up to the runner, and the flag. */
import flag from './assets/flag.svg' with { type: 'text' };
import { html, SafeHtml } from './html';
import { RUNNER } from './page';

/** The drawing's size, which stretches to the page's width and keeps its height. */
const WIDTH = 1200;
const HEIGHT = 250;

/** The height of the curve at every 100 units of the width. */
const CURVE = [96, 91.2, 99.6, 121.2, 149.5, 170.5, 171.6, 150, 121.1, 99.6, 87.8, 86.8, 96];
const STEP = WIDTH / (CURVE.length - 1);

/** Where the track starts and where the flag stands. */
const START = 62;
const FINISH = 1070;
/** The runner's nearest place to each end, so that it never leaves the page or hides the flag. */
const FIRST = 100;
const LAST = 1000;

/** The runner's feet are this far below the top of its drawing, on a curve it stands on. */
const RUNNER_ABOVE = 84;

/** How far below the curve each band's middle runs, its width, and its color. */
const BANDS = [
  { color: '#f66444', middle: 7.5, width: 15 },
  { color: '#ffbf45', middle: 29.5, width: 13 },
  { color: '#35bfb2', middle: 49.5, width: 11 },
];

const heightAt = (index: number) => CURVE[Math.min(CURVE.length - 1, Math.max(0, index))] ?? 0;

/** The slope at a point, as the line between its neighbors has it. */
const slopeAt = (index: number) => (heightAt(index + 1) - heightAt(index - 1)) / 2;

/** The curve's height at `x`: the cubic that passes through each point with its slope. */
function curveAt(x: number): number {
  const index = Math.min(CURVE.length - 2, Math.floor(x / STEP));
  const t = x / STEP - index;
  const [from, to] = [heightAt(index), heightAt(index + 1)];
  const [out, into] = [slopeAt(index), slopeAt(index + 1)];
  const [t2, t3] = [t * t, t * t * t];
  return (
    (2 * t3 - 3 * t2 + 1) * from +
    (t3 - 2 * t2 + t) * out +
    (3 * t2 - 2 * t3) * to +
    (t3 - t2) * into
  );
}

/** The curve as a path, `below` units lower. */
function pathBelow(below: number): string {
  const segments = CURVE.slice(1).map((to, index) => {
    const x = index * STEP;
    const first = heightAt(index) + slopeAt(index) / 3;
    const second = to - slopeAt(index + 1) / 3;
    const points = [
      [x + STEP / 3, first],
      [x + (2 * STEP) / 3, second],
      [x + STEP, to],
    ].map(([px = 0, py = 0]) => `${px.toFixed(1)} ${(py + below).toFixed(1)}`);
    return `C${points.join(' ')}`;
  });
  return `M0 ${(heightAt(0) + below).toFixed(1)}${segments.join('')}`;
}

const PATHS = BANDS.map(({ color, middle, width }) => ({ color, path: pathBelow(middle), width }));

function ribbon(x: number, startLine: boolean): SafeHtml {
  return html`<svg
    class="ribbon"
    viewBox="0 0 ${WIDTH} ${HEIGHT}"
    preserveAspectRatio="none"
    fill="none"
    aria-hidden="true"
  >
    <clipPath id="run"><path d="M0 0H${x.toFixed(1)}V${HEIGHT}H0z" /></clipPath>
    ${PATHS.map(({ path, width }) => html`<path d="${path}" stroke="#4b3a60" stroke-width="${width}" />`)}
    <g clip-path="url(#run)">
      ${PATHS.map(
        ({ color, path, width }) =>
          html`<path d="${path}" stroke="${color}" stroke-width="${width}" />`,
      )}
    </g>
    ${
      startLine &&
      html`<path
        d="M${START} ${(curveAt(START) - 3).toFixed(1)}v62"
        stroke="#fff6e9"
        stroke-width="4"
      />`
    }
  </svg>`;
}

/**
 * The track with the runner at `progress`, from 0 to 1, or at rest behind the start line. `label`
 * says the same in words.
 */
export function trackOf(progress: number | undefined, label: string): SafeHtml {
  const rest = progress === undefined;
  const x = rest ? START : Math.min(LAST, Math.max(FIRST, START + progress * (FINISH - START)));
  const place = `left:${((x / WIDTH) * 100).toFixed(2)}%;top:${Math.round(curveAt(x) - RUNNER_ABOVE)}px`;
  return html`<div class="track ${rest && 'rest'}" role="img" aria-label="${label}">
    ${ribbon(x, rest)}
    <span class="runner" style="${place}">${RUNNER}</span>
    <span class="flag" style="left:${((FINISH / WIDTH) * 100).toFixed(2)}%;top:-10px"
      >${new SafeHtml(flag)}</span
    >
  </div>`;
}

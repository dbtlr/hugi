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

/** A place on the track, from 0 at the start to 1 at the flag, as a distance across the drawing. */
const across = (share: number) => START + Math.min(1, Math.max(0, share)) * (FINISH - START);

const percent = (x: number) => `${((x / WIDTH) * 100).toFixed(2)}%`;

function ribbon(x: number, startLine: boolean, marks: readonly number[]): SafeHtml {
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
    ${marks.map(
      (mark) =>
        html`<path
          d="M${mark.toFixed(1)} ${(curveAt(mark) - 3).toFixed(1)}v62"
          stroke="#251d32"
          stroke-width="3"
          vector-effect="non-scaling-stroke"
        />`,
    )}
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
 * A step on the track. `from` and `to` are shares of the lane's usual pace; the current step can lack
 * them, and is then named at the runner.
 */
export type TrackStep = {
  readonly name: string;
  readonly from?: number;
  readonly to?: number;
  readonly current: boolean;
};

export type OnTrack = {
  /** How far the runner is, from 0 to 1. */
  readonly place: number;
  /** Where the usual pace would be; absent when the run has no pace. */
  readonly usual?: number;
  readonly steps?: readonly TrackStep[];
};

/** A name's width across the drawing on the narrowest page that shows more than one. */
const LETTER = 10.5;
const LONGEST_NAME = 24;
const NAME_GAP = 26;
/** How far below the curve a name stands, clear of the lowest band. */
const NAME_BELOW = 62;

type PlacedName = { readonly step: TrackStep; readonly x: number; readonly half: number };

/** The lowest point of the curve above a name. */
const lowest = (x: number, half: number) =>
  Math.max(curveAt(Math.max(0, x - half)), curveAt(x), curveAt(Math.min(WIDTH - 1, x + half)));

/** The current step's name, then the longest other steps' names, as long as each has room. */
function namesOf(steps: readonly TrackStep[], runner: number): PlacedName[] {
  const placed: PlacedName[] = [];
  const length = ({ from = 0, to = 0 }: TrackStep) => to - from;
  const byWeight = steps.toSorted(
    (left, right) => Number(right.current) - Number(left.current) || length(right) - length(left),
  );
  for (const step of byWeight) {
    const half = (Math.min(LONGEST_NAME, step.name.length) * LETTER) / 2;
    const { from, to } = step;
    const middle =
      from === undefined || to === undefined ? runner : (across(from) + across(to)) / 2;
    const x = Math.min(WIDTH - half - 12, Math.max(half + 12, middle));
    const free = placed.every((other) => Math.abs(other.x - x) >= other.half + half + NAME_GAP);
    if (free) {
      placed.push({ half, step, x });
    }
  }
  return placed;
}

/**
 * The track with a run on it, or with the runner at rest behind the start line. `label` says the same
 * in words.
 */
export function trackOf(run: OnTrack | undefined, label: string): SafeHtml {
  const rest = run === undefined;
  const x = rest ? START : Math.min(LAST, Math.max(FIRST, across(run.place)));
  const place = `left:${percent(x)};top:${Math.round(curveAt(x) - RUNNER_ABOVE)}px`;
  const steps = run?.steps ?? [];
  const usual = run?.usual === undefined ? undefined : Math.min(LAST, across(run.usual));
  const marks = steps
    .flatMap(({ from }) => (from === undefined ? [] : [across(from)]))
    .filter((at) => at > START && at < FINISH);
  return html`<div class="track ${rest && 'rest'}" role="img" aria-label="${label}">
    ${ribbon(x, rest, marks)}
    ${namesOf(steps, x).map(
      ({ half, step, x: at }) =>
        html`<span
          class="leg ${step.current && 'now'}"
          style="left:${percent(at)};top:${Math.round(lowest(at, half) + NAME_BELOW)}px"
          >${step.name}</span
        >`,
    )}
    ${
      usual !== undefined &&
      html`<span
        class="usual ${Math.abs(usual - x) < 130 && 'near'} ${usual > WIDTH / 2 && 'late'}"
        style="left:${percent(usual)};top:${Math.round(curveAt(usual) - 48)}px"
      >
        <span>Usual pace</span></span
      >`
    }
    <span class="runner" style="${place}">${RUNNER}</span>
    <span class="flag" style="left:${percent(FINISH)};top:-10px">${new SafeHtml(flag)}</span>
  </div>`;
}

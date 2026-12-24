/**
 * The pages' own fonts, inside the binary. A page carries the ones it uses as `data:` URLs, so an
 * unpaired browser needs no second address to load from. All are under the SIL Open Font License;
 * `assets` keeps each license.
 */
import barlowCondensed from './assets/barlow-condensed-latin-700-normal.woff2' with { type: 'file' };
import dmSans from './assets/dm-sans-latin-400-normal.woff2' with { type: 'file' };
import dmSansBold from './assets/dm-sans-latin-700-normal.woff2' with { type: 'file' };
import jetBrainsMono from './assets/jetbrains-mono-latin-400-normal.woff2' with { type: 'file' };

const FACES = [
  { family: 'Barlow Condensed', path: barlowCondensed, weight: 700 },
  { family: 'DM Sans', path: dmSans, weight: 400 },
  { family: 'DM Sans', path: dmSansBold, weight: 700 },
  { family: 'JetBrains Mono', path: jetBrainsMono, weight: 400 },
];

const NOTICE = `/* Fonts under the SIL Open Font License 1.1 (https://openfontlicense.org):
Barlow Condensed, copyright 2017 The Barlow Project Authors (https://github.com/jpt/barlow);
DM Sans, copyright 2014 The DM Sans Project Authors (https://github.com/googlefonts/dm-fonts);
JetBrains Mono, copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono). */`;

async function readFaces(): Promise<string> {
  const faces = await Promise.all(
    FACES.map(async ({ family, path, weight }) => {
      const data = Buffer.from(await Bun.file(path).arrayBuffer()).toString('base64');
      return `@font-face { font-family: "${family}"; font-weight: ${weight}; font-display: block; src: url(data:font/woff2;base64,${data}) format("woff2"); }`;
    }),
  );
  return [NOTICE, ...faces].join('\n');
}

let faces: Promise<string> | undefined;

/** The `@font-face` rules of every font, read once. */
export function fontFaces(): Promise<string> {
  faces ??= readFaces();
  return faces;
}

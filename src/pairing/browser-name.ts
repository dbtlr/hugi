/**
 * What `hugi pair --list` calls a browser: a name from its `User-Agent`, such as `Safari on iPhone`.
 * It is a label the browser chose, never proof. Only the names below can come out, so nothing from
 * the header reaches a terminal or the log.
 */
type Names = readonly (readonly [name: string, sign: RegExp])[];

// The first sign that matches wins: Edge also says Chrome, and Chrome also says Safari.
const BROWSERS: Names = [
  ['Edge', /\bEdg(?:e|A|iOS)?\//u],
  ['Firefox', /\b(?:Firefox|FxiOS)\//u],
  ['Chrome', /\b(?:Chrome|CriOS)\//u],
  ['Safari', /\bSafari\//u],
];
const DEVICES: Names = [
  ['iPhone', /\biPhone\b/u],
  ['iPad', /\biPad\b/u],
  ['Android', /\bAndroid\b/u],
  ['Mac', /\bMacintosh\b/u],
  ['Windows', /\bWindows\b/u],
  ['Linux', /\bLinux\b/u],
];

const nameIn = (names: Names, userAgent: string): string | undefined =>
  names.find(([, sign]) => sign.test(userAgent))?.[0];

export function browserNameOf(userAgent: string): string {
  return `${nameIn(BROWSERS, userAgent) ?? 'Unknown browser'} on ${nameIn(DEVICES, userAgent) ?? 'unknown device'}`;
}

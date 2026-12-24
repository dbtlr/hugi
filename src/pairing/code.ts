/**
 * The one-time code `hugi pair` prints and a person types into a browser
 * (docs/reference/pairing.md): eight characters of 5 random bits each, so 40 bits. The alphabet
 * leaves out `I`, `L`, `O` and `U`, and the first three are read as the digits they look like.
 */
import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE = /^[0-9A-HJKMNP-TV-Z]{8}$/u;
const CODE_BYTES = 5;

/** A new code, without its hyphen. `random` gives the five bytes it is made of. */
export function newCode(random: () => Uint8Array = () => randomBytes(CODE_BYTES)): string {
  const bits = [...random()].map((byte) => byte.toString(2).padStart(8, '0')).join('');
  return (bits.match(/.{5}/gu) ?? []).map((group) => ALPHABET[Number.parseInt(group, 2)]).join('');
}

/** `code` as it is shown: two groups of four. */
export function formatCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** The code a person typed, or undefined when the text cannot be one. */
export function readCode(typed: string): string | undefined {
  const code = typed
    .toUpperCase()
    .replaceAll(/[\s-]/gu, '')
    .replaceAll(/[IL]/gu, '1')
    .replaceAll('O', '0');
  return CODE.test(code) ? code : undefined;
}

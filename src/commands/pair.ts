/**
 * `hugi pair`: make a one-time code that lets a browser see Hugi's pages, list the paired browsers,
 * or end one (docs/reference/pairing.md). It works on the service's own files, so it needs no
 * running service.
 */
import { Command, FatalError, UsageError } from '@loomcli/core';
import type { View } from '@loomcli/core';
import { json } from '@loomcli/plugins/format';
import { helpCommand } from '@loomcli/plugins/help/extension';

import { loadConfig } from '../config/load';
import { formatCode } from '../pairing/code';
import { CODE_LIFE_MS, createPairingStore } from '../pairing/store';
import type { PairedBrowser } from '../pairing/store';
import { resolveConfigPath, resolvePairingDir } from '../source/locations';
import { PAIRING_PATH } from '../web/http';

const DETAILS = `Run it on the Mac that runs Hugi, as the user who runs the service. Open the address in the browser and enter the code. The code works once and expires after 10 minutes.

A browser stays paired until you remove it or it goes unused for 90 days. Use --list to see the paired browsers and their IDs. Use --remove to end one; its next request gets the pairing page.

See docs/reference/pairing.md for the limits and the stored files.`;

/** Exit 1: the configuration has no address for a browser to open. */
class NoWebError extends FatalError {
  override readonly name = 'NoWebError';
  static override readonly exitCode = 1;
}

/** Exit 1: no paired browser has the id. */
class BrowserNotFoundError extends FatalError {
  override readonly name = 'BrowserNotFoundError';
  static override readonly exitCode = 1;
}

/** Exit 2: the options do not fit together. */
class PairUsageError extends UsageError {
  override readonly name = 'PairUsageError';
}

/** What each form of the command reports. */
export type PairReport =
  | { readonly code: string; readonly url: string; readonly expiresAt: string }
  | { readonly browsers: readonly PairedBrowser[] }
  | { readonly removed: PairedBrowser };

const dayOf = (at: Date): string => at.toISOString().slice(0, 10);
const minuteOf = (at: Date): string => `${dayOf(at)} ${at.toISOString().slice(11, 16)} UTC`;

function renderBrowsers(browsers: readonly PairedBrowser[]): string {
  if (browsers.length === 0) {
    return 'No browser is paired.\n';
  }
  const width = Math.max(...browsers.map(({ name }) => name.length));
  return browsers
    .map(
      ({ id, lastUsedAt, name, pairedAt }) =>
        `${id}  ${name.padEnd(width)}  paired ${dayOf(pairedAt)}  last used ${minuteOf(lastUsedAt)}\n`,
    )
    .join('');
}

export function renderPairReport(report: PairReport): string {
  if ('browsers' in report) {
    return renderBrowsers(report.browsers);
  }
  if ('removed' in report) {
    return `Removed ${report.removed.id}, ${report.removed.name}.\n`;
  }
  return [
    `Code:    ${report.code}`,
    `Open:    ${report.url}`,
    `Expires: in ${CODE_LIFE_MS / 60_000} minutes. It works once.`,
    '',
  ].join('\n');
}

const textView: View<PairReport> = { render: renderPairReport };

export function pairCommand() {
  return new Command('pair', {
    description: "Pair a browser, so it can see Hugi's pages.",
  })
    .extend(helpCommand({ details: DETAILS }))
    .option('list', { description: 'List the paired browsers.', type: 'boolean' })
    .option('remove', { description: 'End the pairing with this ID.', type: 'string' })
    .option('config', {
      description:
        'The configuration file; also HUGI_CONFIG, else $XDG_CONFIG_HOME/hugi/config.yaml.',
      type: 'string',
    })
    .result<PairReport>({ views: { json: json(), text: textView } })
    .views({ text: textView }, { default: 'text' })
    .action(async ({ host, options, out }) => {
      if (options.list && options.remove !== undefined) {
        throw new PairUsageError('--list and --remove cannot be used together.');
      }
      const store = createPairingStore(resolvePairingDir(host.home), {
        now: () => new Date(),
        warn: (message) => void out.warn(message),
      });
      if (options.list) {
        await out.results({ browsers: await store.list() });
        return;
      }
      if (options.remove !== undefined) {
        const removed = await store.remove(options.remove);
        if (removed === undefined) {
          throw new BrowserNotFoundError(
            `No paired browser has the id "${options.remove}". Run "hugi pair --list" to see the ids.`,
          );
        }
        await out.results({ removed });
        return;
      }
      const path = resolveConfigPath(options.config, host.env, host.home);
      const { web } = await loadConfig(path);
      if (web === undefined) {
        throw new NoWebError(
          `Hugi serves no pages: ${path} has no web settings. Set web.port and web.url, then restart the service.`,
        );
      }
      const { code, expiresAt } = await store.createCode();
      await out.results({
        code: formatCode(code),
        expiresAt: expiresAt.toISOString(),
        url: `${web.url}${PAIRING_PATH}`,
      });
    });
}

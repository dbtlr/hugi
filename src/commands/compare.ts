/**
 * `hugi compare <owner/repo>`: each lane's verdict set beside the hosted result of the same lane
 * at the same commit, read from GitHub as the Hugi App (README, "Comparing verdicts with the
 * hosted results"). It exits 0 with a report, 1 with none, and 2 for a usage error.
 */
import { Command, FatalError, LoomError, UsageError } from '@loomcli/core';
import type { Host, View } from '@loomcli/core';
import { json } from '@loomcli/plugins/format';
import { helpCommand } from '@loomcli/plugins/help/extension';

import { compareRepository } from '../compare/compare';
import { renderReport } from '../compare/report';
import type { ComparisonReport } from '../compare/report';
import { createRequestBudget } from '../compare/reserve';
import type { RequestBudget } from '../compare/reserve';
import { loadConfig } from '../config/load';
import type { ReadText } from '../config/load';
import { isRepositoryName } from '../config/schema';
import type { GitHubAppConfig, HugiConfig } from '../config/schema';
import { messageOf } from '../errors';
import { createInstallationTokens, GitHubAppError, requireGitHubApp } from '../github/app-auth';
import type { InstallationLookup, InstallationTokens } from '../github/app-auth';
import { createGitHubReader } from '../github/client';
import type { ComparisonReader, GitHubReader } from '../github/client';
import type { Fetch } from '../github/pull-request';
import { admitted } from '../queue/poll';
import { resolveConfigPath } from '../source/locations';

const DESCRIPTION =
  "Set each lane's verdict beside the hosted result of the same lane at the same commit.";

const DETAILS = `hugi compare reads, as the Hugi GitHub App, the lane statuses Hugi posted on the repository's default branch commits since --since and on the head commits of the hosted pull_request runs created since then, pairs each with the lane's hosted job at the same commit, and classes it: agrees, hugi fails, hugi passes, selection differs, or not comparable with a reason. It stores nothing. The table lists each lane's counts and then the entries to look at; --format json prints the same report, and --format jsonl the same JSON on one line.

--since takes a date, YYYY-MM-DD (midnight UTC), or a UTC time in ISO 8601 ending in Z; it defaults to 14 days ago. It holds back the requests the service needs until the App installation's rate limit resets, and stops at that reserve.

Exit codes: 0 with a report, whatever it holds; 1 with none, saying why (the configuration, the App's installation or a permission, a failed read, or the reserve); 2 for a usage error. The README's "Comparing verdicts with the hosted results" section has the rules.`;

/** How far back the window starts by default. */
const DEFAULT_DAYS = 14;

/** Exit 2: an argument of `hugi compare` is malformed. */
class CompareUsageError extends UsageError {
  override readonly name = 'CompareUsageError';
}

/** Exit 1: the comparison cannot produce a report, and prints none. */
class CompareFailedError extends FatalError {
  override readonly name = 'CompareFailedError';
  static override readonly exitCode = 1;
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z$/u;

/** The time `text` names, or `undefined` when it is not a real date or UTC time in the accepted forms. */
function sinceTime(text: string): Date | undefined {
  const date = DATE.exec(text);
  if (date !== null) {
    const [year, month, day] = [Number(date[1]), Number(date[2]), Number(date[3])];
    const time = new Date(Date.UTC(year, month - 1, day));
    const real =
      time.getUTCFullYear() === year &&
      time.getUTCMonth() === month - 1 &&
      time.getUTCDate() === day;
    return real ? time : undefined;
  }
  const time = UTC_TIME.test(text) ? new Date(text) : undefined;
  return time === undefined || Number.isNaN(time.getTime()) ? undefined : time;
}

/**
 * The window's start: `--since` as a date (midnight UTC) or a UTC time ending in `Z`, or 14 days
 * before `now` when it is absent. A value that does not parse, or lies after `now`, is a usage error.
 */
export function parseSince(text: string | undefined, now: Date): Date {
  if (text === undefined) {
    return new Date(now.getTime() - DEFAULT_DAYS * 24 * 60 * 60 * 1000);
  }
  const since = sinceTime(text);
  if (since === undefined) {
    throw new CompareUsageError(
      `--since "${text}" is not a date as YYYY-MM-DD or a UTC time in ISO 8601 ending in Z, such as 2026-11-20T08:00:00Z.`,
    );
  }
  if (since > now) {
    throw new CompareUsageError(`--since ${text} lies in the future; give a time before now.`);
  }
  return since;
}

/** Seams a test replaces; production reads the file from disk and GitHub over the network. */
export type CompareCommandOverrides = {
  readonly readText?: ReadText;
  readonly fetch?: Fetch;
  readonly now?: () => Date;
  /** The App's installation tokens, in place of minting them with the private key. */
  readonly installations?: (
    app: GitHubAppConfig,
    fetch: Fetch,
  ) => InstallationTokens & InstallationLookup;
};

type CompareHost = Pick<Host, 'home' | 'platform' | 'spawn' | 'uid'>;

/** The enrolled repositories on installation `id`; one the App is not installed on is on none. */
async function enrolledOn(
  tokens: InstallationLookup,
  config: HugiConfig,
  id: number,
): Promise<string[]> {
  const enrolled: string[] = [];
  for (const repository of config.repositories) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one lookup at a time, as the service mints
      if ((await tokens.installationOf(repository)).id === id) {
        enrolled.push(repository);
      }
    } catch (error) {
      if (!(error instanceof GitHubAppError && error.status === 404)) {
        throw error;
      }
    }
  }
  return enrolled;
}

/** Each repository's reader, with its installation token, behind the request budget. */
function readersBehind(
  fetch: Fetch,
  tokens: InstallationTokens,
  budget: () => RequestBudget,
): (repository: string) => GitHubReader & ComparisonReader {
  const readers = new Map<string, GitHubReader & ComparisonReader>();
  return (repository) => {
    let reader = readers.get(repository);
    if (reader === undefined) {
      reader = createGitHubReader({
        beforeRequest: () => budget().beforeRequest(),
        fetch,
        onRateLimit: (limit) => budget().onRateLimit(limit),
        token: tokens(repository),
      });
      readers.set(repository, reader);
    }
    return reader;
  };
}

type Comparison = {
  readonly config: HugiConfig;
  readonly repository: string;
  readonly since: Date;
  readonly now: () => Date;
  readonly fetch: Fetch;
  readonly tokens: InstallationTokens & InstallationLookup;
};

/** Compare as the App: the reserve kept for the service on the repository's installation. */
async function compareAsApp(comparison: Comparison): Promise<ComparisonReport> {
  const { config, now, repository, tokens } = comparison;
  const installation = await tokens.installationOf(repository);
  const enrolled = await enrolledOn(tokens, config, installation.id);
  const hooks: { budget?: RequestBudget } = {};
  const readerOf = readersBehind(comparison.fetch, tokens, () => hooks.budget!);
  hooks.budget = createRequestBudget({
    countAdmitted: async () => {
      let count = 0;
      for (const each of enrolled) {
        // oxlint-disable-next-line no-await-in-loop -- one request at a time keeps the reserve exact
        count += admitted(await readerOf(each).openPullRequests(each), config.allowlist).length;
      }
      return count;
    },
    now,
    pollIntervalSeconds: config.pollIntervalSeconds,
    repositories: enrolled.length,
  });
  return compareRepository({
    botLogin: `${installation.appSlug}[bot]`,
    reader: readerOf(repository),
    repository,
    window: { since: comparison.since, until: now() },
  });
}

const tableView: View<ComparisonReport> = { render: renderReport };

/** Every failure as one the run reports: Loom's own as they are, any other as exit 1 with its message. */
function asFailure(error: unknown, repository: string): unknown {
  if (error instanceof LoomError) {
    return error;
  }
  return new CompareFailedError(
    `Cannot compare ${repository}, so no report is printed: ${messageOf(error)}`,
    {
      cause: error,
    },
  );
}

export function compareCommand(overrides: CompareCommandOverrides = {}) {
  return new Command('compare', { description: DESCRIPTION })
    .extend(helpCommand({ details: DETAILS }))
    .argument('repository', {
      description: 'The repository on GitHub, owner/name.',
      required: true,
    })
    .option('since', {
      description:
        'The window start: YYYY-MM-DD (midnight UTC) or a UTC time ending in Z; 14 days ago by default.',
      type: 'string',
    })
    .option('config', {
      description:
        'The configuration file; also HUGI_CONFIG, else $XDG_CONFIG_HOME/hugi/config.yaml.',
      type: 'string',
    })
    .result<ComparisonReport>({ views: { json: json(), table: tableView } })
    .views({ table: tableView }, { default: 'table' })
    .action(async ({ args, host, log, options, out }) => {
      const now = overrides.now ?? (() => new Date());
      const { repository } = args;
      if (!isRepositoryName(repository)) {
        throw new CompareUsageError(`"${repository}" is not a GitHub repository as owner/name.`);
      }
      const since = parseSince(options.since, now());
      let report: ComparisonReport;
      try {
        const config = await loadConfig(
          resolveConfigPath(options.config, host.env, host.home),
          overrides.readText,
        );
        const app = requireGitHubApp(config);
        const fetch: Fetch = overrides.fetch ?? ((url, init) => globalThis.fetch(url, init));
        const tokens = overrides.installations?.(app, fetch) ?? appTokens(app, fetch, host);
        log.info(`hugi compare reads ${repository} from ${since.toISOString()}.`);
        report = await compareAsApp({ config, fetch, now, repository, since, tokens });
      } catch (error) {
        throw asFailure(error, repository);
      }
      log.info(
        `hugi compare read ${report.commitsChecked} commits and ${report.entries.length} entries of ${repository}.`,
      );
      await out.results(report);
    });
}

/** The App's installation tokens, minted with its private key on this host. */
function appTokens(app: GitHubAppConfig, fetch: Fetch, host: CompareHost) {
  return createInstallationTokens({
    app,
    fetch,
    home: host.home,
    platform: host.platform,
    spawn: host.spawn,
    uid: host.uid,
  });
}

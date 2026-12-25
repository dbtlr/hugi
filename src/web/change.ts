/** The change a run tested, and where GitHub shows it. */
import { isRepositoryName } from '../config/schema';
import type { RunRecord } from '../runs/record';
import { html } from './html';
import type { SafeHtml } from './html';
import { shortSha } from './words';

const FULL_SHA = /^[0-9a-f]{40}$/u;

/** The repository's page on GitHub, unless it is a local repository. */
function githubUrlOf(repository: string): string | undefined {
  return repository.startsWith('local/') || !isRepositoryName(repository)
    ? undefined
    : `https://github.com/${repository}`;
}

/** Where GitHub shows the change a run tested: its pull request, or its commit. */
export function changeUrlOf({ commit, pullRequest, repository }: RunRecord): string | undefined {
  const url = githubUrlOf(repository);
  if (url === undefined) {
    return undefined;
  }
  if (pullRequest !== undefined) {
    return `${url}/pull/${pullRequest.number}`;
  }
  return FULL_SHA.test(commit.head) ? `${url}/commit/${commit.head}` : undefined;
}

/** The change on a line of its own: the pull request, the head commit, and the tested merge. */
export function changeLine(run: RunRecord): SafeHtml {
  const { commit, pullRequest } = run;
  const url = changeUrlOf(run);
  const number = pullRequest && html`<b>#${pullRequest.number}</b>`;
  const merge =
    commit.merge !== undefined && html` tested as merge <code>${shortSha(commit.merge)}</code>`;
  return html`<p class="change">
    ${number && html`<span>${url === undefined ? number : html`<a href="${url}">${number}</a>`} ${pullRequest?.title}</span>`}
    <span class="soft">commit <code>${shortSha(commit.head)}</code>${merge}</span>
  </p>`;
}

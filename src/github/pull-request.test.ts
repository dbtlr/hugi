import { expect, test } from 'bun:test';

import { factsOf } from './pull-request';

const HEAD = 'a'.repeat(40);
const MERGE = 'b'.repeat(40);

/** The fields Hugi reads from GitHub's single-pull-request response, plus some it ignores. */
const BODY = {
  base: { ref: 'main', sha: 'c'.repeat(40) },
  head: { label: 'someone:feature', ref: 'feature', sha: HEAD },
  merge_commit_sha: MERGE,
  mergeable: true,
  number: 7,
  state: 'open',
  title: 'Add a feature',
  user: { id: 1, login: 'octocat' },
};

test('the facts are the state, the merge, and the head and base, with the head branch unowned', () => {
  expect(factsOf(BODY, 7)).toEqual({
    author: 'octocat',
    baseRef: 'main',
    headRef: 'feature',
    headSha: HEAD,
    mergeCommitSha: MERGE,
    mergeable: true,
    number: 7,
    state: 'open',
    title: 'Add a feature',
  });
});

test.each([
  ['absent', undefined, undefined],
  ['of another type', 7, 'octocat'],
  ['empty', '', { login: '' }],
  ['null, as for a deleted account', null, null],
])(
  'a title and author that are %s are left out, and the facts still stand',
  (_name, title, user) => {
    const facts = factsOf({ ...BODY, title, user }, 7);
    expect(facts).toMatchObject({ headSha: HEAD, number: 7 });
    expect(facts).not.toHaveProperty('title');
    expect(facts).not.toHaveProperty('author');
  },
);

test('a merge GitHub has not computed reads as null mergeable and no merge commit', () => {
  expect(factsOf({ ...BODY, merge_commit_sha: null, mergeable: null }, 7)).toMatchObject({
    mergeCommitSha: null,
    mergeable: null,
  });
});

test.each([
  ['a body that is not an object', '<html>', 'it has no head or base'],
  ['a missing head', { ...BODY, head: undefined }, 'it has no head or base'],
  [
    'a head sha that is not a full sha',
    { ...BODY, head: { ...BODY.head, sha: 'abc' } },
    'its head.sha is not a full sha',
  ],
  [
    'a mergeable that is not true, false, or null',
    { ...BODY, mergeable: 'yes' },
    'its mergeable is not true, false, or null',
  ],
  [
    'a merge commit sha that is a number',
    { ...BODY, merge_commit_sha: 7 },
    'its merge_commit_sha is not a full sha or null',
  ],
  [
    'a merge commit sha that is not a full sha',
    { ...BODY, merge_commit_sha: 'abc' },
    'its merge_commit_sha is not a full sha or null',
  ],
  [
    'an empty head branch',
    { ...BODY, head: { ...BODY.head, ref: '' } },
    'its head.ref or base.ref is not a branch name',
  ],
  ['an unknown state', { ...BODY, state: 'merged' }, 'its state is "merged"'],
  ['another pull request', { ...BODY, number: 8 }, 'it describes pull request 8'],
])('%s is malformed, naming the field at fault', (_name, body, detail) => {
  expect(factsOf(body, 7)).toBe(detail);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { GitHubIssuesProvider, normalizeGitHubDestination } from '../src/server/github-issues-provider.mjs';
import { FakeGitHub, FIXTURE_CREDENTIAL, FIXTURE_DESTINATION } from './fixtures/fake-github.mjs';

test('reject former owner and lookalikes before any request', () => {
  for (const login of ['Nobodyworld', 'nobodyproduction5885-other', 'external']) {
    assert.throws(() => normalizeGitHubDestination(login + '/repository'), { code: 'GITHUB_DESTINATION' });
  }
  assert.equal(normalizeGitHubDestination(FIXTURE_DESTINATION.toUpperCase()), FIXTURE_DESTINATION);
});

test('bind issue destinations to the canonical user, full name and account ID', async () => {
  const fake = new FakeGitHub();
  const provider = new GitHubIssuesProvider({ credential: FIXTURE_CREDENTIAL, transport: fake.transport });
  const original = fake.repo;
  const result = await provider.validateDestination(FIXTURE_DESTINATION);
  assert.equal(result.repositoryId, original.id);
  for (const change of [
    { owner: { ...original.owner, id: 127373451 } },
    { owner: { ...original.owner, login: 'Nobodyworld' } },
    { owner: { ...original.owner, type: 'Organization' } },
    { owner: { login: original.owner.login } },
    { full_name: 'Nobodyworld/repository' },
  ]) {
    fake.repo = { ...original, ...change };
    await assert.rejects(provider.validateDestination(FIXTURE_DESTINATION), { code: 'GITHUB_DESTINATION' });
  }
  assert.equal(fake.creates, 0);
});

import assert from 'node:assert/strict';

// Synthetic only. No credential discovery and no network fallback.
export const FIXTURE_CREDENTIAL = 'synthetic-feedback-github-credential';
export const FIXTURE_DESTINATION = 'nobodyproduction5885/repository';
export const jsonResponse = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });

export class FakeGitHub {
  calls = [];
  issues = [];
  creates = 0;
  repo = { id: 1234, name: 'repository', full_name: 'nobodyproduction5885/repository', owner: { login: 'nobodyproduction5885', id: 372019000, type: 'User' }, has_issues: true, archived: false, disabled: false };
  labels = ['bug', 'review'];
  intercept = null;
  loseResponse = false;

  issue(body = '', number = 1) {
    return { id: 9000 + number, number, html_url: `https://github.com/${FIXTURE_DESTINATION}/issues/${number}`,
      state: 'open', updated_at: '2026-09-07T12:00:00Z', title: 'Synthetic issue', body };
  }

  transport = async (url, options) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin, 'https://api.github.com');
    assert.equal(options.headers.Authorization, `Bearer ${FIXTURE_CREDENTIAL}`);
    assert.equal(options.redirect, 'manual');
    const request = { method: options.method, path: parsed.pathname, query: parsed.search, payload: options.body ? JSON.parse(options.body) : null };
    this.calls.push(request); // Deliberately excludes headers/credential.
    const intercepted = await this.intercept?.(request);
    if (intercepted) return intercepted;
    const base = `/repos/${FIXTURE_DESTINATION}`;
    if (request.method === 'GET' && request.path === base) return jsonResponse(this.repo);
    if (request.path.startsWith(`${base}/labels/`)) {
      const label = decodeURIComponent(request.path.slice(`${base}/labels/`.length));
      return this.labels.includes(label) ? jsonResponse({ name: label }) : jsonResponse({ secret: FIXTURE_CREDENTIAL }, 404);
    }
    if (request.method === 'POST' && request.path === `${base}/issues`) {
      this.creates++;
      const issue = this.issue(request.payload.body, this.issues.length + 1);
      this.issues.push(issue);
      if (this.loseResponse) throw new Error(`Upstream response lost ${FIXTURE_CREDENTIAL}`);
      return jsonResponse(issue, 201);
    }
    if (request.method === 'GET' && request.path === `${base}/issues`) {
      const page = Number(parsed.searchParams.get('page'));
      return jsonResponse(this.issues.slice((page - 1) * 100, page * 100));
    }
    if (request.method === 'GET' && request.path.startsWith(`${base}/issues/`)) {
      const issue = this.issues.find((item) => item.number === Number(request.path.split('/').at(-1)));
      return issue ? jsonResponse(issue) : jsonResponse({ secret: FIXTURE_CREDENTIAL }, 404);
    }
    return jsonResponse({ secret: FIXTURE_CREDENTIAL }, 404);
  };
}

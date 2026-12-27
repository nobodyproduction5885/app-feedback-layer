import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextInboxIndex, renderOverviewProjectRows, selectableProjects } from '../src/public/dashboard-render.mjs';

test('overview renders healthy metrics beside a bounded unavailable project state', () => {
  const projects = [
    {
      id: 'healthy',
      key: 'healthy-project',
      name: 'Healthy project',
      active: true,
      storageState: 'active',
      stats: { total: 7, pendingReview: 3, pendingVerification: 2 },
      activity: [{ eventType: 'annotation.created' }],
    },
    {
      id: 'unavailable',
      key: 'unavailable-project',
      name: 'Unavailable project',
      active: true,
      storageState: 'unavailable',
      stats: null,
      activity: [],
      error: 'C:\\private\\feedback.sqlite: owner-only failure',
    },
  ];

  const rows = renderOverviewProjectRows(projects);
  assert.match(rows, /Healthy project/);
  assert.match(rows, /<td>7<\/td>/);
  assert.match(rows, /<td>3<\/td>/);
  assert.match(rows, /<td>2<\/td>/);
  assert.match(rows, /Unavailable project/);
  assert.match(rows, /data-storage-state="unavailable"/);
  assert.match(rows, />Unavailable<\/span>/);
  assert.doesNotMatch(rows, /private|feedback\.sqlite|owner-only failure/i);
  assert.deepEqual(selectableProjects(projects).map((project) => project.id), ['healthy']);
});

test('overview uses bounded labels for every unavailable storage classification', () => {
  const rows = renderOverviewProjectRows([
    { name: 'Invalid', key: 'invalid', active: true, storageState: 'invalid_storage', stats: null, activity: [] },
    { name: 'Integrity', key: 'integrity', active: true, storageState: 'integrity_failed', stats: null, activity: [] },
  ]);
  assert.match(rows, /Invalid storage/);
  assert.match(rows, /Integrity failed/);
});

test('review inbox keyboard navigation remains bounded at both ends', () => {
  assert.equal(nextInboxIndex(0, 5, 'ArrowUp'), 0);
  assert.equal(nextInboxIndex(0, 5, 'ArrowDown'), 1);
  assert.equal(nextInboxIndex(4, 5, 'ArrowDown'), 4);
  assert.equal(nextInboxIndex(2, 5, 'Home'), 0);
  assert.equal(nextInboxIndex(2, 5, 'End'), 4);
  assert.equal(nextInboxIndex(2, 5, 'Enter'), 2);
  assert.equal(nextInboxIndex(0, 0, 'ArrowDown'), -1);
});

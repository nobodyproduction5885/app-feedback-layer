const UNAVAILABLE_STATES = new Set(['inactive', 'invalid_storage', 'integrity_failed', 'unavailable']);

const STORAGE_STATE_LABELS = Object.freeze({
  inactive: 'Inactive',
  invalid_storage: 'Invalid storage',
  integrity_failed: 'Integrity failed',
  unavailable: 'Unavailable',
});

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

export function selectableProjects(projects = []) {
  return projects.filter((project) => project?.active !== false && !UNAVAILABLE_STATES.has(project?.storageState));
}

export function nextInboxIndex(index, total, key) {
  if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1) return -1;
  if (key === 'Home') return 0;
  if (key === 'End') return total - 1;
  if (key === 'ArrowDown') return Math.min(total - 1, index + 1);
  if (key === 'ArrowUp') return Math.max(0, index - 1);
  return index;
}

function unavailableLabel(project) {
  if (project?.stats) return null;
  return STORAGE_STATE_LABELS[project?.storageState] || STORAGE_STATE_LABELS.unavailable;
}

function metricCell(stats, key, label) {
  const value = stats?.[key];
  return Number.isFinite(value) && value >= 0
    ? `<td>${value}</td>`
    : `<td aria-label="${label} unavailable"><span aria-hidden="true">—</span></td>`;
}

export function renderOverviewProjectRows(projects = []) {
  return projects.map((project) => {
    const unavailable = unavailableLabel(project);
    const activity = Array.isArray(project?.activity) ? project.activity : [];
    const latestState = unavailable
      ? `<span class="badge storage-${escapeHtml(project?.storageState || 'unavailable')}">${escapeHtml(unavailable)}</span>`
      : activity[0]?.eventType
        ? escapeHtml(String(activity[0].eventType).replaceAll('.', ' '))
        : '<span class="muted">No activity</span>';
    return `<tr data-storage-state="${escapeHtml(project?.storageState || 'unavailable')}">
      <td class="name-cell">${escapeHtml(project?.name)}<div class="muted mono">${escapeHtml(project?.key)}</div></td>
      ${metricCell(project?.stats, 'total', 'Annotations')}
      ${metricCell(project?.stats, 'pendingReview', 'Review count')}
      ${metricCell(project?.stats, 'pendingVerification', 'Verification count')}
      <td>${latestState}</td>
    </tr>`;
  }).join('');
}

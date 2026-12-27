import { renderPromotionWorkspace, wirePromotionWorkspace } from './promotion-ui.mjs';
import { escapeHtml, nextInboxIndex, renderOverviewProjectRows, selectableProjects } from './dashboard-render.mjs';

const app = document.querySelector('#app');
const toastRegion = document.querySelector('#toast-region');

const state = {
  token: null,
  app: null,
  projects: [],
  projectId: null,
  view: 'overview',
  overview: null,
  annotations: [],
  annotation: null,
  sessions: [],
  doctor: null,
  filters: { q: '', status: '', kind: '', priority: '', anchorHealth: '' },
  mergeSelection: new Set(),
  mergePreview: null,
  splitPreview: null,
  reanchorPreview: null,
  importPreview: null,
  importDocument: null,
};

const icons = {
  overview: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>',
  inbox: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M4 4h16v14H4z"/><path d="M4 14h5l2 3h2l2-3h5"/></svg>',
  sessions: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
  projects: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M3 6h7l2 2h9v11H3z"/></svg>',
  doctor: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M9 3h6v3H9z"/><path d="M5 6h14v15H5z"/><path d="M9 11h6M12 8v6"/></svg>',
  plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M12 5v14M5 12h14"/></svg>',
  external: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M14 4h6v6M20 4l-9 9"/><path d="M18 13v7H4V6h7"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M12 3v12M7 10l5 5 5-5"/><path d="M4 19h16"/></svg>',
  note: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M5 4h14v13l-4 4H5z"/><path d="M15 17v4M8 8h8M8 12h8"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="m5 12 4 4L19 6"/></svg>',
  empty: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M5 4h14v16H5z"/><path d="M8 8h8M8 12h5"/></svg>',
};

function formatDate(value, withTime = true) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat(undefined, {
    month: 'short', day: 'numeric', year: date.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined,
    hour: withTime ? 'numeric' : undefined, minute: withTime ? '2-digit' : undefined,
  }).format(date);
}

function shortSha(value) {
  return value ? String(value).slice(0, 9) : 'no commit';
}

function badge(value, family = 'status') {
  return `<span class="badge ${family}-${escapeHtml(value)}">${escapeHtml(String(value).replaceAll('_', ' '))}</span>`;
}

function toast(message, type = '') {
  const element = document.createElement('div');
  element.className = `toast ${type}`;
  element.textContent = message;
  toastRegion.append(element);
  setTimeout(() => element.remove(), 4200);
}

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (state.token) headers.Authorization = `Bearer ${state.token}`;
  if (options.body && !(options.body instanceof FormData) && typeof options.body !== 'string') {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(options.body);
  }
  const response = await fetch(path, { ...options, headers });
  const contentType = response.headers.get('content-type') || '';
  const payload = contentType.includes('application/json') ? await response.json() : await response.text();
  if (!response.ok) throw new Error(payload?.error || payload || `Request failed (${response.status})`);
  return payload;
}

async function download(path, filename, options = {}) {
  const headers = { Authorization: `Bearer ${state.token}`, ...(options.headers || {}) };
  const response = await fetch(path, { ...options, headers });
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    throw new Error(payload.error || 'Download failed.');
  }
  const blob = await response.blob();
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function selectedProject() {
  return activeProjects().find((project) => project.id === state.projectId) || null;
}

function activeProjects() {
  return selectableProjects(state.projects);
}

function routeView() {
  const view = location.hash.replace(/^#\/?/, '').split('?')[0];
  return ['overview', 'inbox', 'sessions', 'projects', 'doctor'].includes(view) ? view : 'overview';
}

function shell() {
  const project = selectedProject();
  const selectableProjects = activeProjects();
  app.className = '';
  app.innerHTML = `
    <div class="shell">
      <aside class="rail" aria-label="Primary navigation">
        <div class="rail-brand">
          <div class="brand-mark" aria-hidden="true"><span></span><span></span><span></span></div>
          <strong>Feedback Layer</strong>
        </div>
        <nav class="rail-nav">
          ${navButton('overview', 'Overview')}
          ${navButton('inbox', 'Annotations')}
          ${navButton('sessions', 'Sessions')}
          ${navButton('projects', 'Projects')}
          ${navButton('doctor', 'Diagnostics')}
        </nav>
        <div class="rail-footer">
          <div class="rail-status"><span class="status-dot"></span><span>Local service<br>Loopback only</span></div>
          <div class="muted" style="font-size:11px">v${escapeHtml(state.app?.version || '0.2.0')}</div>
        </div>
      </aside>
      <header class="topbar">
        <div class="topbar-title">
          <h1>${escapeHtml(viewTitle(state.view))}</h1>
          <p>${project ? `${escapeHtml(project.name)} · ${escapeHtml(project.git?.branch || 'not a Git repository')} · ${escapeHtml(shortSha(project.git?.commitSha))}` : 'Register a project to begin capturing annotations.'}</p>
        </div>
        <div class="topbar-actions">
          <select id="project-select" class="select project-select" aria-label="Active project" ${selectableProjects.length ? '' : 'disabled'}>
            ${selectableProjects.length ? selectableProjects.map((item) => `<option value="${item.id}" ${item.id === state.projectId ? 'selected' : ''}>${escapeHtml(item.name)}</option>`).join('') : '<option>No available projects</option>'}
          </select>
          ${state.app?.demoMode ? `<a class="button dark" href="/demo" target="_blank" rel="noreferrer">${icons.external}<span>Open demo</span></a>` : ''}
        </div>
      </header>
      <main id="main-content" class="main" tabindex="-1"><div class="loading-block"><div class="spinner" aria-label="Loading"></div></div></main>
    </div>
    ${newAnnotationDialog()}
    ${verifyDialog()}
    ${sessionDialog()}
    ${reanchorDialog()}
    ${mergeDialog()}
    ${splitDialog()}
    ${importDialog()}
  `;

  document.querySelectorAll('[data-nav]').forEach((button) => button.addEventListener('click', () => {
    location.hash = button.dataset.nav;
  }));
  document.querySelector('#project-select')?.addEventListener('change', async (event) => {
    state.projectId = event.target.value;
    localStorage.setItem('feedback-layer.projectId', state.projectId);
    state.annotation = null;
    await renderView();
  });
  wireDialogs();
}

function navButton(view, label) {
  return `<button class="nav-button" type="button" data-nav="${view}" ${state.view === view ? 'aria-current="page"' : ''}>${icons[view]}<span>${label}</span></button>`;
}

function viewTitle(view) {
  return { overview: 'Portfolio overview', inbox: 'Annotation inbox', sessions: 'Feedback sessions', projects: 'Registered projects', doctor: 'Diagnostics' }[view];
}

async function boot() {
  try {
    const bootstrap = await api('/api/bootstrap');
    state.token = bootstrap.session.token;
    state.app = bootstrap.app;
    state.projects = bootstrap.projects;
    const stored = localStorage.getItem('feedback-layer.projectId');
    state.projectId = activeProjects().some((project) => project.id === stored) ? stored : activeProjects()[0]?.id || null;
    state.view = routeView();
    shell();
    window.addEventListener('hashchange', async () => {
      state.view = routeView();
      shell();
      await renderView();
    });
    await renderView();
  } catch (error) {
    app.className = '';
    app.innerHTML = `<div class="boot-screen"><div class="brand-mark" aria-hidden="true"><span></span><span></span><span></span></div><h1>Feedback Layer could not start</h1><div class="error-box">${escapeHtml(error.message)}</div></div>`;
  }
}

async function refreshProjects() {
  const payload = await api('/api/projects');
  state.projects = payload.projects;
  if (!activeProjects().some((project) => project.id === state.projectId)) state.projectId = activeProjects()[0]?.id || null;
}

async function renderView() {
  const main = document.querySelector('#main-content');
  if (!main) return;
  main.innerHTML = '<div class="loading-block"><div class="spinner" aria-label="Loading"></div></div>';
  try {
    if (state.view === 'overview') await renderOverview(main);
    if (state.view === 'inbox') await renderInbox(main);
    if (state.view === 'sessions') await renderSessions(main);
    if (state.view === 'projects') await renderProjects(main);
    if (state.view === 'doctor') await renderDoctor(main);
  } catch (error) {
    main.innerHTML = `<div class="error-box"><strong>Unable to load this view.</strong><br>${escapeHtml(error.message)}</div>`;
  }
}

async function renderOverview(main) {
  const payload = await api('/api/overview');
  state.overview = payload;
  const latestActivity = payload.projects
    .flatMap((project) => project.activity.map((event) => ({ ...event, projectName: project.name })))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .slice(0, 12);

  main.innerHTML = `
    <div class="page-header">
      <div><h2>Development feedback at a glance</h2><p>Raw observations stay here until you decide they are ready to become formal work. External completion never replaces your manual verification.</p></div>
      <div class="page-actions"><button class="button primary" data-open-new>${icons.plus}New annotation</button></div>
    </div>
    <section class="metrics-strip" aria-label="Portfolio metrics">
      ${metric('Projects', payload.totals.projects, 'Registered local stores')}
      ${metric('Annotations', payload.totals.annotations, 'Across all projects')}
      ${metric('Needs review', payload.totals.pendingReview, 'Captured, not triaged')}
      ${metric('Verify', payload.totals.pendingVerification, 'Resolved externally')}
      ${metric('Stale anchors', payload.totals.staleAnchors, 'Need re-anchoring')}
    </section>
    <div class="overview-grid">
      <section class="panel">
        <div class="panel-header"><div><h3>Project feedback posture</h3><p>Feedback Layer stores each project independently.</p></div><button class="button small" data-nav-projects>Manage</button></div>
        ${payload.projects.length ? `<table class="data-table"><thead><tr><th>Project</th><th>Annotations</th><th>Review</th><th>Verify</th><th>Latest state</th></tr></thead><tbody>${renderOverviewProjectRows(payload.projects)}</tbody></table>` : emptyState('No projects registered', 'Register a local project to create its project-owned annotation store.', 'Register project', 'projects')}
      </section>
      <section class="panel">
        <div class="panel-header"><div><h3>Recent activity</h3><p>Append-only lifecycle events.</p></div></div>
        <div class="panel-body">${latestActivity.length ? `<ol class="activity-list">${latestActivity.map((event) => `<li class="activity-item"><span class="activity-marker"></span><div><strong>${escapeHtml(event.eventType.replaceAll('.', ' '))}</strong><p>${escapeHtml(event.projectName)} · ${formatDate(event.createdAt)}</p></div></li>`).join('')}</ol>` : '<div class="empty-state"><p>No annotation activity yet.</p></div>'}</div>
      </section>
    </div>`;

  main.querySelector('[data-open-new]')?.addEventListener('click', openNewAnnotation);
  main.querySelector('[data-nav-projects]')?.addEventListener('click', () => { location.hash = 'projects'; });
}

function metric(label, value, note) {
  return `<div class="metric"><div class="metric-label">${label}</div><div class="metric-value">${value}</div><div class="metric-note">${note}</div></div>`;
}

async function loadAnnotations() {
  if (!state.projectId) {
    state.annotations = [];
    state.annotation = null;
    return;
  }
  const params = new URLSearchParams({ projectId: state.projectId, limit: '300' });
  if (state.filters.q) params.set('q', state.filters.q);
  if (state.filters.status) params.set('status', state.filters.status);
  if (state.filters.kind) params.set('kind', state.filters.kind);
  if (state.filters.priority) params.set('priority', state.filters.priority);
  if (state.filters.anchorHealth) params.set('anchorHealth', state.filters.anchorHealth);
  const payload = await api(`/api/annotations?${params}`);
  state.annotations = payload.annotations;
  if (!state.annotation || !state.annotations.some((item) => item.id === state.annotation.id)) {
    state.annotation = state.annotations[0] ? (await api(`/api/annotations/${state.annotations[0].id}?projectId=${state.projectId}`)).annotation : null;
  }
}

async function renderInbox(main) {
  if (!state.projectId) {
    main.innerHTML = emptyState('Register a project first', 'Feedback Layer keeps annotations in a project-owned .feedback directory.', 'Open projects', 'projects');
    wireEmptyNav(main);
    return;
  }
  await loadAnnotations();
  main.innerHTML = `
    <div class="page-header">
       <div><h2>Review inbox</h2><p>Keyboard-first triage with deterministic priority ordering. Selecting or viewing a record never advances its lifecycle.</p></div>
       <div class="page-actions"><button class="button" data-merge-selected>Merge selected</button><button class="button" data-import>Import</button><button class="button primary" data-open-new>${icons.plus}New annotation</button></div>
    </div>
    <section class="inbox-shell">
      <div class="inbox-list-pane">
        <div class="inbox-toolbar">
          <div class="filter-row">
            <input class="input search" id="filter-query" type="search" placeholder="Search annotations" value="${escapeHtml(state.filters.q)}">
            <select class="select" id="filter-status"><option value="">All states</option>${['captured','reviewed','resolved','verified','dismissed','stale'].map((value) => `<option value="${value}" ${state.filters.status === value ? 'selected' : ''}>${value}</option>`).join('')}</select>
             <select class="select" id="filter-kind"><option value="">All types</option>${['bug','improvement','question','note'].map((value) => `<option value="${value}" ${state.filters.kind === value ? 'selected' : ''}>${value}</option>`).join('')}</select>
             <select class="select" id="filter-priority"><option value="">All priorities</option>${['critical','high','medium','low','none'].map((value) => `<option value="${value}" ${state.filters.priority === value ? 'selected' : ''}>${value}</option>`).join('')}</select>
             <select class="select" id="filter-anchor"><option value="">All anchor states</option>${['resolved','ambiguous','stale','manual','unknown'].map((value) => `<option value="${value}" ${state.filters.anchorHealth === value ? 'selected' : ''}>${value}</option>`).join('')}</select>
          </div>
        </div>
        <div class="annotation-list" aria-label="Annotations">${annotationList()}</div>
      </div>
      <article class="detail-pane">${state.annotation ? annotationDetail(state.annotation) : detailEmpty()}</article>
    </section>`;
  wireInbox(main);
}

function annotationList() {
  if (!state.annotations.length) return '<div class="empty-state"><h3>No annotations found</h3><p>Adjust the filters or capture a new observation.</p></div>';
  return state.annotations.map((item) => `<div class="annotation-row-wrap"><label class="merge-check"><input type="checkbox" data-merge-id="${item.id}" ${state.mergeSelection.has(item.id) ? 'checked' : ''}><span class="visually-hidden">Select ${escapeHtml(item.displayId)} for merge</span></label><button type="button" class="annotation-row" data-annotation-id="${item.id}" ${state.annotation?.id === item.id ? 'aria-current="true"' : ''}>
    <div class="annotation-row-head"><span class="annotation-id">${item.displayId}</span>${badge(item.status)}</div>
    <h3 class="annotation-title">${escapeHtml(item.title)}</h3>
    <p class="annotation-preview">${escapeHtml(item.observation)}</p>
    <div class="annotation-meta">${badge(item.kind, 'kind')}${item.priority !== 'none' ? badge(item.priority, 'priority') : ''}${item.anchorHealth === 'stale' ? badge('stale', 'status') : ''}</div>
  </button></div>`).join('');
}

function detailEmpty() {
  return `<div class="detail-empty"><div><div class="empty-illustration">${icons.empty}</div><h3>Select an annotation</h3><p>Review its evidence, refine the outcome, and return after implementation for manual verification.</p></div></div>`;
}

function annotationDetail(annotation) {
  const constraints = annotation.constraints.join('\n');
  const tags = annotation.tags.join(', ');
  const anchor = annotation.anchor || {};
  const statusEditor = annotation.status === 'verified'
    ? '<div class="field"><label>Lifecycle state</label><span class="help-text">Verified annotations must be reopened before a lifecycle state can be selected.</span></div>'
    : `<div class="field"><label for="edit-status">Lifecycle state</label><select id="edit-status" name="status" class="select">${options(['captured','reviewed','resolved','dismissed','stale'], annotation.status)}</select><span class="help-text">Verified is entered only through the dedicated owner-verification action.</span></div>`;
  return `
    <header class="detail-header">
      <div class="detail-header-top"><div><div class="detail-kicker">${annotation.displayId}</div><h2>${escapeHtml(annotation.title)}</h2></div><div class="detail-actions">
        <button class="button small" data-export="markdown">${icons.download}Markdown</button>
        <button class="button small" data-export="json">${icons.download}JSON</button>
        <button class="button small" data-reanchor>Re-anchor</button>
        <button class="button small" data-split>Split</button>
        ${annotation.status === 'resolved' ? `<button class="button primary small" data-verify>${icons.check}Verify</button>` : ''}
        ${['verified','dismissed'].includes(annotation.status) ? '<button class="button small" data-reopen>Reopen</button>' : ''}
      </div></div>
      <div class="detail-meta">${badge(annotation.status)}${badge(annotation.kind, 'kind')}${annotation.priority !== 'none' ? badge(annotation.priority, 'priority') : ''}<span>Updated ${formatDate(annotation.updatedAt)}</span><span>Revision ${annotation.revision}</span></div>
    </header>
    <div class="detail-content">
      <form id="annotation-edit" class="detail-section">
        <div class="form-grid">
          <div class="field full"><label for="edit-title">Title</label><input id="edit-title" name="title" class="input" value="${escapeHtml(annotation.title)}" required maxlength="300"></div>
          <div class="field"><label for="edit-kind">Type</label><select id="edit-kind" name="kind" class="select">${options(['bug','improvement','question','note'], annotation.kind)}</select></div>
          <div class="field"><label for="edit-priority">Priority</label><select id="edit-priority" name="priority" class="select">${options(['none','low','medium','high','critical'], annotation.priority)}</select></div>
          ${statusEditor}
          <div class="field"><label for="edit-route">Route</label><input id="edit-route" name="route" class="input mono" value="${escapeHtml(annotation.route || '')}"></div>
          <div class="field full"><label for="edit-observation">Observation</label><textarea id="edit-observation" name="observation" class="textarea" required>${escapeHtml(annotation.observation)}</textarea></div>
          <div class="field full"><label for="edit-outcome">Desired outcome</label><textarea id="edit-outcome" name="desiredOutcome" class="textarea">${escapeHtml(annotation.desiredOutcome || '')}</textarea></div>
          <div class="field full"><label for="edit-why">Why it matters</label><textarea id="edit-why" name="whyItMatters" class="textarea">${escapeHtml(annotation.whyItMatters || '')}</textarea></div>
          <div class="field full"><label for="edit-constraints">Constraints <span class="muted">— one per line</span></label><textarea id="edit-constraints" name="constraints" class="textarea">${escapeHtml(constraints)}</textarea></div>
          <div class="field full"><label for="edit-tags">Tags <span class="muted">— comma separated</span></label><input id="edit-tags" name="tags" class="input" value="${escapeHtml(tags)}"></div>
        </div>
        <div class="form-actions"><button class="button primary" type="submit">Save annotation</button></div>
      </form>
      <section class="detail-section"><h3>Current anchor</h3>${anchorView(anchor)}<div class="help-text" style="margin-top:10px">Stable IDs are resolved before accessibility, route/component, fingerprints, selector, and structural fallbacks. Duplicate strong IDs and ties remain ambiguous.</div></section>
      <section class="detail-section verification-workspace"><h3>Owner verification workspace</h3><div class="evidence-grid"><div><h4>Original and prior anchor evidence</h4>${anchorHistoryView(annotation.anchorHistory)}</div><div><h4>Current resolution evidence</h4>${resolutionHistoryView(annotation.resolutionHistory)}</div></div><div><h4>Prior verification history</h4>${verificationHistoryView(annotation.verificationHistory)}</div>${relationView(annotation.relations)}</section>
      <section class="detail-section"><h3>Evidence</h3>${attachmentView(annotation)}<div id="attachment-preview" class="attachment-preview" aria-live="polite"></div><div class="file-control" style="margin-top:12px"><input id="attachment-input" class="visually-hidden" type="file" accept="image/png,image/jpeg,image/webp,image/gif,text/plain,text/markdown,application/json"><button class="button" type="button" data-choose-attachment>Choose screenshot or evidence</button><span id="attachment-file-state" class="help-text" role="status">No file selected. PNG, JPEG, WebP, GIF, text, Markdown, or JSON up to 5 MB.</span><button class="button" type="button" data-upload-attachment hidden>Attach selected evidence</button><button class="button ghost" type="button" data-remove-attachment hidden>Remove selected file</button></div></section>
      <section class="detail-section"><h3>Annotation thread</h3>${noteView(annotation.notes)}<form id="note-form" class="form-grid" style="margin-top:16px"><div class="field"><label for="note-category">Entry type</label><select id="note-category" name="category" class="select">${options(['general','clarification','decision','constraint','implementation','agent_response','verification','reopen'], 'general')}</select></div><div class="field"><label for="note-author">Author</label><input id="note-author" name="author" class="input" value="owner"></div><div class="field full"><label for="note-body">Add to thread</label><textarea id="note-body" name="body" class="textarea" required></textarea></div><div class="form-actions full"><button class="button" type="submit">Add note</button></div></form></section>
      ${renderPromotionWorkspace(annotation)}
    </div>`;
}

function options(values, current) {
  return values.map((value) => `<option value="${value}" ${value === current ? 'selected' : ''}>${value.replaceAll('_', ' ')}</option>`).join('');
}

function anchorView(anchor) {
  if (!anchor) return '<p class="muted">No anchor recorded.</p>';
  const rows = [
    ['Type', anchor.anchorType], ['Health', anchor.health], ['Stable ID', anchor.stableId], ['Accessible role', anchor.role],
    ['Accessible name', anchor.accessibleName], ['Text excerpt', anchor.textExcerpt], ['CSS selector', anchor.cssSelector], ['Route', anchor.route],
  ].filter(([, value]) => value);
  return `<div class="anchor-box"><dl>${rows.map(([name, value]) => `<dt>${escapeHtml(name)}</dt><dd class="${name.includes('ID') || name.includes('selector') || name === 'Route' ? 'mono' : ''}">${escapeHtml(value)}</dd>`).join('')}</dl></div>`;
}

function noteView(notes) {
  if (!notes.length) return '<p class="muted">No clarification, decision, implementation, or verification notes yet.</p>';
  return `<div class="note-thread">${notes.map((note) => `<article class="note" data-category="${note.category}"><div class="note-head"><strong>${escapeHtml(note.category.replaceAll('_', ' '))}</strong><span>${escapeHtml(note.author)}</span><span>${formatDate(note.createdAt)}</span></div><div class="note-body">${escapeHtml(note.body)}</div></article>`).join('')}</div>`;
}

function anchorHistoryView(history = []) {
  if (!history.length) return '<p class="muted">No anchor has been replaced. The current anchor remains the original capture evidence.</p>';
  return `<ol class="compact-history">${history.map((item) => `<li><strong>Revision ${item.priorRevision}</strong> · ${escapeHtml(item.replacementReason)} · ${escapeHtml(item.replacementSource)}<br><span>${escapeHtml(item.stableId || item.accessibleName || item.cssSelector || item.anchorType)} · ${formatDate(item.replacedAt)}</span></li>`).join('')}</ol>`;
}

function resolutionHistoryView(history = []) {
  if (!history.length) return '<p class="muted">No live resolution attempt recorded.</p>';
  return `<ol class="compact-history">${history.slice(0, 8).map((item) => `<li>${badge(item.state)} <strong>Anchor r${item.anchorRevision}</strong><br><span>${escapeHtml(item.reasonCodes.join(', '))} · ${formatDate(item.createdAt)}</span></li>`).join('')}</ol>`;
}

function verificationHistoryView(history = []) {
  if (!history.length) return '<p class="muted">No owner verification attempt recorded.</p>';
  return `<ol class="compact-history">${history.map((item) => `<li>${badge(item.result)} <span>Annotation r${item.annotationRevision} · ${formatDate(item.createdAt)}</span></li>`).join('')}</ol>`;
}

function relationView(relations = []) {
  if (!relations.length) return '';
  return `<div><h4>Merge and split provenance</h4><ol class="compact-history">${relations.map((item) => `<li><strong>${escapeHtml(item.relationType.replaceAll('_', ' '))}</strong> · ${escapeHtml(item.sourceAnnotationId)} → ${escapeHtml(item.targetAnnotationId)}</li>`).join('')}</ol></div>`;
}

function attachmentView(annotation) {
  const attachments = annotation.attachments || [];
  if (!attachments.length) return '<p class="muted">No attachments. You can add a screenshot after capture without changing the annotation identity.</p>';
  const controls = new Map((annotation.attachmentControls || []).map((item) => [item.attachmentId, item]));
  return `<div class="attachment-list">${attachments.map((item) => { const control = controls.get(item.id) || { revision: 0, reviewExcluded: false, exportExcluded: false }; return `<div class="attachment"><div><strong>${escapeHtml(item.filename)}</strong><span>${escapeHtml(item.mediaType)} · ${Math.ceil(item.byteLength / 1024)} KB · ${item.sha256.slice(0, 12)}</span><div class="attachment-controls"><label><input type="checkbox" data-attachment-control="${item.id}" data-control="reviewExcluded" data-revision="${control.revision}" ${control.reviewExcluded ? 'checked' : ''}> Hide in review</label><label><input type="checkbox" data-attachment-control="${item.id}" data-control="exportExcluded" data-revision="${control.revision}" ${control.exportExcluded ? 'checked' : ''}> Exclude from export</label></div></div><button class="button small" type="button" data-attachment="${item.id}" data-media-type="${escapeHtml(item.mediaType)}">Preview</button></div>`; }).join('')}</div>`;
}


function wireInbox(main) {
  main.querySelector('[data-open-new]')?.addEventListener('click', openNewAnnotation);
  const rows = [...main.querySelectorAll('[data-annotation-id]')];
  rows.forEach((row, index) => row.addEventListener('click', async () => {
    const payload = await api(`/api/annotations/${row.dataset.annotationId}?projectId=${state.projectId}`);
    state.annotation = payload.annotation;
    await renderInbox(main);
  }));
  rows.forEach((row, index) => row.addEventListener('keydown', (event) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const nextIndex = nextInboxIndex(index, rows.length, event.key);
    rows[nextIndex]?.focus();
  }));
  main.querySelectorAll('[data-merge-id]').forEach((checkbox) => checkbox.addEventListener('change', () => {
    if (checkbox.checked) state.mergeSelection.add(checkbox.dataset.mergeId); else state.mergeSelection.delete(checkbox.dataset.mergeId);
  }));
  main.querySelector('[data-merge-selected]')?.addEventListener('click', () => {
    if (state.mergeSelection.size < 2) { toast('Select at least two annotations to preview a merge.', 'error'); return; }
    const dialog = document.querySelector('#merge-dialog');
    dialog.querySelector('[data-merge-summary]').textContent = `${state.mergeSelection.size} source annotations selected. Every source, note, attachment, and anchor remains preserved.`;
    state.mergePreview = null;
    dialog.querySelector('[data-merge-apply]').hidden = true;
    dialog.showModal();
  });
  main.querySelector('[data-import]')?.addEventListener('click', () => document.querySelector('#import-dialog').showModal());
  const refreshFilters = async () => {
    state.filters.q = main.querySelector('#filter-query').value.trim();
    state.filters.status = main.querySelector('#filter-status').value;
    state.filters.kind = main.querySelector('#filter-kind').value;
    state.filters.priority = main.querySelector('#filter-priority').value;
    state.filters.anchorHealth = main.querySelector('#filter-anchor').value;
    state.annotation = null;
    await renderInbox(main);
  };
  let debounce;
  main.querySelector('#filter-query')?.addEventListener('input', () => { clearTimeout(debounce); debounce = setTimeout(refreshFilters, 250); });
  main.querySelector('#filter-status')?.addEventListener('change', refreshFilters);
  main.querySelector('#filter-kind')?.addEventListener('change', refreshFilters);
  main.querySelector('#filter-priority')?.addEventListener('change', refreshFilters);
  main.querySelector('#filter-anchor')?.addEventListener('change', refreshFilters);

  const edit = main.querySelector('#annotation-edit');
  edit?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(edit);
    try {
      const body = {
        expectedRevision: state.annotation.revision,
        title: form.get('title'), kind: form.get('kind'), priority: form.get('priority'),
        route: form.get('route'), observation: form.get('observation'), desiredOutcome: form.get('desiredOutcome'), whyItMatters: form.get('whyItMatters'),
        constraints: String(form.get('constraints') || '').split(/\r?\n/).map((value) => value.trim()).filter(Boolean),
        tags: String(form.get('tags') || '').split(',').map((value) => value.trim()).filter(Boolean),
      };
      if (form.has('status')) body.status = form.get('status');
      const payload = await api(`/api/annotations/${state.annotation.id}?projectId=${state.projectId}`, {
        method: 'PATCH',
        body,
      });
      state.annotation = payload.annotation;
      toast('Annotation saved.', 'success');
      await renderInbox(main);
    } catch (error) { toast(error.message, 'error'); }
  });

  main.querySelector('#note-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      await api(`/api/annotations/${state.annotation.id}/notes?projectId=${state.projectId}`, { method: 'POST', body: { category: form.get('category'), author: form.get('author'), body: form.get('body') } });
      state.annotation = (await api(`/api/annotations/${state.annotation.id}?projectId=${state.projectId}`)).annotation;
      toast('Thread entry added.', 'success');
      await renderInbox(main);
    } catch (error) { toast(error.message, 'error'); }
  });

  const attachmentInput = main.querySelector('#attachment-input');
  const attachmentState = main.querySelector('#attachment-file-state');
  const uploadAttachment = main.querySelector('[data-upload-attachment]');
  const removeAttachment = main.querySelector('[data-remove-attachment]');
  let selectedAttachment = null;
  function showSelectedAttachment(file) {
    selectedAttachment = file || null;
    if (attachmentState) attachmentState.textContent = selectedAttachment
      ? `${selectedAttachment.name} · ${Math.ceil(selectedAttachment.size / 1024)} KB selected and ready to attach.`
      : 'No file selected. PNG, JPEG, WebP, GIF, text, Markdown, or JSON up to 5 MB.';
    if (uploadAttachment) uploadAttachment.hidden = !selectedAttachment;
    if (removeAttachment) removeAttachment.hidden = !selectedAttachment;
    if (!selectedAttachment && attachmentInput) attachmentInput.value = '';
  }
  attachmentInput?.addEventListener('change', (event) => {
    const file = event.target.files[0];
    if (file) showSelectedAttachment(file);
  });
  uploadAttachment?.addEventListener('click', async () => {
    const file = selectedAttachment;
    if (!file) return;
    uploadAttachment.disabled = true;
    if (attachmentState) attachmentState.textContent = `${file.name} selected; attaching evidence…`;
    try {
      const dataBase64 = await fileToBase64(file);
      await api('/api/attachments', { method: 'POST', body: { projectId: state.projectId, annotationId: state.annotation.id, filename: file.name, mediaType: file.type || 'application/octet-stream', dataBase64 } });
      state.annotation = (await api(`/api/annotations/${state.annotation.id}?projectId=${state.projectId}`)).annotation;
      toast('Evidence attached.', 'success');
      await renderInbox(main);
    } catch (error) {
      uploadAttachment.disabled = false;
      if (attachmentState) attachmentState.textContent = `${file.name} remains selected; attaching failed.`;
      toast(error.message, 'error');
    }
  });
  main.querySelector('[data-choose-attachment]')?.addEventListener('click', () => attachmentInput?.click());
  removeAttachment?.addEventListener('click', () => showSelectedAttachment(null));

  main.querySelectorAll('[data-attachment]').forEach((button) => button.addEventListener('click', async () => {
    try {
      const response = await fetch(`/api/attachments/${button.dataset.attachment}?projectId=${state.projectId}`, { headers: { Authorization: `Bearer ${state.token}` } });
      if (!response.ok) throw new Error('Unable to load attachment.');
      const blob = await response.blob();
      const preview = main.querySelector('#attachment-preview');
      if (preview.dataset.objectUrl) URL.revokeObjectURL(preview.dataset.objectUrl);
      preview.replaceChildren();
      if (button.dataset.mediaType.startsWith('image/')) {
        const url = URL.createObjectURL(blob);
        preview.dataset.objectUrl = url;
        const image = document.createElement('img');
        image.src = url; image.alt = 'Verified attachment preview';
        preview.append(image);
      } else {
        const pre = document.createElement('pre');
        pre.textContent = await blob.text();
        preview.append(pre);
      }
    } catch (error) { toast(error.message, 'error'); }
  }));
  main.querySelectorAll('[data-attachment-control]').forEach((control) => control.addEventListener('change', async () => {
    try {
      await api(`/api/annotations/${state.annotation.id}/attachments/${control.dataset.attachmentControl}/controls?projectId=${state.projectId}`, {
        method: 'POST', body: { expectedRevision: Number(control.dataset.revision), [control.dataset.control]: control.checked },
      });
      state.annotation = (await api(`/api/annotations/${state.annotation.id}?projectId=${state.projectId}`)).annotation;
      toast('Attachment presentation controls saved; source evidence was not deleted.', 'success');
      await renderInbox(main);
    } catch (error) { control.checked = !control.checked; toast(error.message, 'error'); }
  }));

  main.querySelectorAll('[data-export]').forEach((button) => button.addEventListener('click', async () => {
    const format = button.dataset.export;
    try {
      await download(`/api/exports/annotation/${state.annotation.id}?projectId=${state.projectId}&format=${format}`, `${state.annotation.displayId}.${format === 'json' ? 'json' : 'md'}`);
      toast(`${format === 'json' ? 'JSON' : 'Markdown'} export created.`, 'success');
    } catch (error) { toast(error.message, 'error'); }
  }));
  main.querySelector('[data-verify]')?.addEventListener('click', () => document.querySelector('#verify-dialog').showModal());
  main.querySelector('[data-reanchor]')?.addEventListener('click', () => {
    const form = document.querySelector('#reanchor-form');
    form.reset();
    form.elements.stableId.value = state.annotation.anchor?.stableId || '';
    form.elements.role.value = state.annotation.anchor?.role || '';
    form.elements.accessibleName.value = state.annotation.anchor?.accessibleName || '';
    form.elements.route.value = state.annotation.anchor?.route || state.annotation.route || '';
    state.reanchorPreview = null;
    document.querySelector('#reanchor-dialog [data-workflow-preview]').textContent = 'Preview the old and proposed anchors before applying.';
    document.querySelector('#reanchor-dialog [data-reanchor-apply]').hidden = true;
    document.querySelector('#reanchor-dialog').showModal();
  });
  main.querySelector('[data-split]')?.addEventListener('click', () => {
    const form = document.querySelector('#split-form'); form.reset();
    form.elements.title.value = state.annotation.title;
    form.elements.observation.value = state.annotation.observation;
    state.splitPreview = null;
    document.querySelector('#split-dialog [data-split-apply]').hidden = true;
    document.querySelector('#split-dialog').showModal();
  });
  main.querySelector('[data-reopen]')?.addEventListener('click', async () => {
    try {
      state.annotation = (await api(`/api/annotations/${state.annotation.id}/reopen?projectId=${state.projectId}`, { method: 'POST', body: { note: 'Reopened from the Feedback Layer dashboard.' } })).annotation;
      toast('Annotation reopened.', 'success');
      await renderInbox(main);
    } catch (error) { toast(error.message, 'error'); }
  });
  wireWorkflowDialogs(main);
  if (state.annotation) {
    const { id: annotationId } = state.annotation;
    const projectId = state.projectId;
    wirePromotionWorkspace(main, { annotation: state.annotation, projectId, api, onChange: async () => {
      if (state.projectId !== projectId || state.annotation?.id !== annotationId) return;
      state.annotation = (await api(`/api/annotations/${annotationId}?projectId=${projectId}`)).annotation;
      await renderInbox(main);
    } });
  }
}

async function renderSessions(main) {
  if (!state.projectId) {
    main.innerHTML = emptyState('Register a project first', 'Sessions group annotations captured during one manual review.', 'Open projects', 'projects');
    wireEmptyNav(main); return;
  }
  state.sessions = (await api(`/api/sessions?projectId=${state.projectId}&limit=300`)).sessions;
  main.innerHTML = `
    <div class="page-header"><div><h2>Feedback sessions</h2><p>A session preserves the objective, route, build context, and annotations from one manual review.</p></div><div class="page-actions"><button class="button primary" data-open-session>${icons.plus}Start session</button></div></div>
    <section class="panel"><div class="panel-header"><div><h3>${escapeHtml(selectedProject().name)}</h3><p>${state.sessions.length} recorded session${state.sessions.length === 1 ? '' : 's'}</p></div></div>
      ${state.sessions.length ? state.sessions.map((session) => `<article class="session-row"><div><h3>${escapeHtml(session.objective || 'Untitled feedback session')}</h3><p>${escapeHtml(session.route || 'No route recorded')}</p><div class="session-meta"><span>${badge(session.status)}</span><span>${formatDate(session.startedAt)}</span><span>${session.annotationCount} annotation${session.annotationCount === 1 ? '' : 's'}</span>${session.branch ? `<span class="mono">${escapeHtml(session.branch)} @ ${escapeHtml(shortSha(session.commitSha))}</span>` : ''}</div></div><div class="page-actions"><button class="button small" data-session-export="${session.id}" data-format="markdown">Markdown</button><button class="button small" data-session-export="${session.id}" data-format="json">JSON</button>${session.status === 'active' ? `<button class="button primary small" data-complete-session="${session.id}">Finish</button>` : ''}</div></article>`).join('') : emptyState('No sessions yet', 'Start a session before manually reviewing an application surface.', 'Start session', 'session')}
    </section>`;
  main.querySelector('[data-open-session]')?.addEventListener('click', () => document.querySelector('#session-dialog').showModal());
  main.querySelector('[data-empty-action="session"]')?.addEventListener('click', () => document.querySelector('#session-dialog').showModal());
  main.querySelectorAll('[data-session-export]').forEach((button) => button.addEventListener('click', async () => {
    try {
      const format = button.dataset.format;
      await download(`/api/exports/session/${button.dataset.sessionExport}?projectId=${state.projectId}&format=${format}`, `feedback-session-${button.dataset.sessionExport}.${format === 'json' ? 'json' : 'md'}`);
      toast('Session export created.', 'success');
    } catch (error) { toast(error.message, 'error'); }
  }));
  main.querySelectorAll('[data-complete-session]').forEach((button) => button.addEventListener('click', async () => {
    try {
      await api(`/api/sessions/${button.dataset.completeSession}/complete?projectId=${state.projectId}`, { method: 'POST', body: { projectId: state.projectId, status: 'completed' } });
      toast('Session completed.', 'success');
      await renderSessions(main);
    } catch (error) { toast(error.message, 'error'); }
  }));
}

async function renderProjects(main) {
  await refreshProjects();
  main.innerHTML = `
    <div class="page-header"><div><h2>Registered projects</h2><p>Each project owns its annotations under <span class="mono">.feedback/</span>. The global registry is only a rebuildable index of local paths.</p></div></div>
    <div class="two-column">
      <section class="panel"><div class="panel-header"><div><h3>Project registry</h3><p>${activeProjects().length} available of ${state.projects.length} registered project${state.projects.length === 1 ? '' : 's'}</p></div></div>
        ${state.projects.length ? state.projects.map((project) => `<article class="project-row"><div><h3>${escapeHtml(project.name)} ${project.active ? project.storageState && project.storageState !== 'active' ? badge(project.storageState, 'status') : '' : badge('inactive', 'status')}</h3><p class="mono">${escapeHtml(project.rootPath)}</p><p>${project.git?.repository ? `${escapeHtml(project.git.branch || 'detached')} · ${escapeHtml(shortSha(project.git.commitSha))}` : 'Not a Git repository'}</p><form class="stack" data-project-settings="${project.id}"><div class="field"><label>Display name</label><input class="input" name="name" maxlength="120" value="${escapeHtml(project.name)}"></div><div class="field"><label>Exact approved origins</label><textarea class="textarea mono" name="allowedOrigins">${escapeHtml(project.allowedOrigins.join('\n'))}</textarea></div><label><input type="checkbox" name="active" ${project.active ? 'checked' : ''}> Active and available to capture clients</label><button class="button small" type="submit">Save project settings</button></form></div><div class="project-stats"><span><strong>${project.stats?.total ?? 0}</strong>annotations</span><span><strong>${project.stats?.pendingReview ?? 0}</strong>review</span></div></article>`).join('') : '<div class="empty-state"><h3>No projects registered</h3><p>Use the form to create the first project-owned feedback store.</p></div>'}
      </section>
      <section class="panel"><div class="panel-header"><div><h3>Register a local project</h3><p>The directory must already exist.</p></div></div><div class="panel-body"><form id="project-form" class="stack">
        <div class="field"><label for="project-name">Display name</label><input id="project-name" name="name" class="input" placeholder="Prompt Vault"></div>
        <div class="field"><label for="project-path">Local project path</label><input id="project-path" name="rootPath" class="input mono" required placeholder="C:\\Samples\\Demo\\Documents\\GitHub\\app-name"><span class="help-text">Feedback Layer creates <span class="mono">.feedback/feedback.sqlite</span> inside this directory.</span></div>
        <div class="field"><label for="project-origins">Approved development origins</label><textarea id="project-origins" name="allowedOrigins" class="textarea mono" placeholder="http://127.0.0.1:5173\nhttp://localhost:5173"></textarea><span class="help-text">One exact origin per line. Unknown origins cannot read or write annotations.</span></div>
        <button class="button primary" type="submit">Register project</button>
      </form></div></section>
    </div>`;
  main.querySelector('#project-form')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    try {
      const payload = await api('/api/projects/register', { method: 'POST', body: {
        name: form.get('name'), rootPath: form.get('rootPath'),
        allowedOrigins: String(form.get('allowedOrigins') || '').split(/\r?\n/).map((value) => value.trim()).filter(Boolean),
      } });
      await refreshProjects();
      state.projectId = payload.project.id;
      localStorage.setItem('feedback-layer.projectId', state.projectId);
      toast('Project registered. Its local feedback store is ready.', 'success');
      shell(); await renderProjects(document.querySelector('#main-content'));
    } catch (error) { toast(error.message, 'error'); }
  });
  main.querySelectorAll('[data-project-settings]').forEach((form) => form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const values = new FormData(form);
    try {
      await api(`/api/projects/${form.dataset.projectSettings}`, { method: 'PATCH', body: {
        name: values.get('name'),
        allowedOrigins: String(values.get('allowedOrigins') || '').split(/\r?\n/).map((value) => value.trim()).filter(Boolean),
        active: values.get('active') === 'on',
      } });
      await refreshProjects();
      toast('Project settings saved. Origin and active-state changes take effect immediately.', 'success');
      if (!state.projectId) {
        state.view = 'projects';
        location.hash = 'projects';
      }
      shell();
      await renderProjects(document.querySelector('#main-content'));
    } catch (error) { toast(error.message, 'error'); }
  }));
}

async function renderDoctor(main) {
  state.doctor = await api('/api/doctor');
  main.innerHTML = `
    <div class="page-header"><div><h2>Local diagnostics</h2><p>Integrity and runtime evidence stays on this machine. This view never includes annotation bodies or attachment contents.</p></div><div>${state.doctor.ok ? badge('verified', 'status') : badge('stale', 'status')}</div></div>
    <div class="two-column"><section class="panel"><div class="panel-header"><div><h3>Runtime</h3><p>Local service configuration</p></div></div><div class="panel-body"><div class="anchor-box"><dl>
      <dt>Version</dt><dd>${escapeHtml(state.doctor.version)}</dd><dt>Node</dt><dd class="mono">${escapeHtml(state.doctor.node)}</dd><dt>Platform</dt><dd>${escapeHtml(state.doctor.platform)}</dd><dt>Data directory</dt><dd class="mono">${escapeHtml(state.doctor.dataDir)}</dd><dt>Registry</dt><dd class="mono">${escapeHtml(state.doctor.registryPath)}</dd>
    </dl></div></div></section><section class="panel"><div class="panel-header"><div><h3>Project databases</h3><p>SQLite quick-check and foreign-key evidence</p></div></div>${state.doctor.projects.map((project) => `<article class="project-row"><div><h3>${escapeHtml(project.name)}</h3><p>${escapeHtml(project.storageState || (project.active ? 'unknown' : 'inactive'))}</p></div><div>${!project.active ? badge('dismissed','status') : project.integrity?.ok ? badge('verified','status') : badge('stale','status')}</div></article>`).join('')}</section></div>`;
}

function emptyState(title, description, actionLabel, action) {
  return `<div class="empty-state"><h3>${escapeHtml(title)}</h3><p>${escapeHtml(description)}</p>${actionLabel ? `<button class="button primary" data-empty-action="${action}">${escapeHtml(actionLabel)}</button>` : ''}</div>`;
}

function wireEmptyNav(root) {
  root.querySelector('[data-empty-action="projects"]')?.addEventListener('click', () => { location.hash = 'projects'; });
}

function newAnnotationDialog() {
  return `<dialog id="new-annotation-dialog" class="modal"><form method="dialog" class="modal-card" id="new-annotation-form"><div class="modal-header"><div><h2>New project annotation</h2><p>Only the observation is required. Refine it later.</p></div><button class="button ghost" type="button" data-close-dialog aria-label="Close">×</button></div><div class="modal-body stack">
    <div class="field"><label for="new-observation">Observation</label><textarea id="new-observation" name="observation" class="textarea" required autofocus placeholder="What did you notice?"></textarea></div>
    <div class="form-grid"><div class="field"><label for="new-kind">Type</label><select id="new-kind" name="kind" class="select">${options(['note','bug','improvement','question'], 'note')}</select></div><div class="field"><label for="new-priority">Priority</label><select id="new-priority" name="priority" class="select">${options(['none','low','medium','high','critical'], 'none')}</select></div><div class="field full"><label for="new-title">Optional title</label><input id="new-title" name="title" class="input" maxlength="300"></div><div class="field full"><label for="new-route">Route or surface</label><input id="new-route" name="route" class="input mono" placeholder="/workspace or project-level"></div></div>
  </div><div class="modal-footer"><button class="button" type="button" data-close-dialog>Cancel</button><button class="button primary" type="submit" value="default">Capture annotation</button></div></form></dialog>`;
}

function verifyDialog() {
  return `<dialog id="verify-dialog" class="modal"><form method="dialog" class="modal-card" id="verify-form"><div class="modal-header"><div><h2>Record manual verification</h2><p>External completion does not count as verification.</p></div><button class="button ghost" type="button" data-close-dialog aria-label="Close">×</button></div><div class="modal-body stack"><div class="field"><label for="verify-result">Result</label><select id="verify-result" name="result" class="select">${options(['verified','still_failing','partial','not_applicable'], 'verified')}</select></div><div class="field"><label for="verify-note">Verification note</label><textarea id="verify-note" name="note" class="textarea" placeholder="What did you test and observe?"></textarea></div></div><div class="modal-footer"><button class="button" type="button" data-close-dialog>Cancel</button><button class="button primary" type="submit" value="default">Save verification</button></div></form></dialog>`;
}

function sessionDialog() {
  return `<dialog id="session-dialog" class="modal"><form method="dialog" class="modal-card" id="session-form"><div class="modal-header"><div><h2>Start feedback session</h2><p>Capture the purpose of this manual review.</p></div><button class="button ghost" type="button" data-close-dialog aria-label="Close">×</button></div><div class="modal-body stack"><div class="field"><label for="session-objective">Review objective</label><textarea id="session-objective" name="objective" class="textarea" required placeholder="Review the desktop sidebar and long-form reading behavior"></textarea></div><div class="field"><label for="session-route">Starting route</label><input id="session-route" name="route" class="input mono" placeholder="/workspace"></div></div><div class="modal-footer"><button class="button" type="button" data-close-dialog>Cancel</button><button class="button primary" type="submit" value="default">Start session</button></div></form></dialog>`;
}

function reanchorDialog() {
  return `<dialog id="reanchor-dialog" class="modal"><form class="modal-card" id="reanchor-form"><div class="modal-header"><div><h2>Manual re-anchor</h2><p>Preview old versus new evidence. Cancel never mutates the annotation.</p></div><button class="button ghost" type="button" data-close-dialog aria-label="Close">×</button></div><div class="modal-body stack"><div class="form-grid"><div class="field"><label for="reanchor-stable">Stable feedback ID</label><input id="reanchor-stable" name="stableId" class="input mono"></div><div class="field"><label for="reanchor-role">Accessible role</label><input id="reanchor-role" name="role" class="input"></div><div class="field full"><label for="reanchor-name">Accessible name</label><input id="reanchor-name" name="accessibleName" class="input"></div><div class="field full"><label for="reanchor-route">Route</label><input id="reanchor-route" name="route" class="input mono"></div><div class="field full"><label for="reanchor-reason">Reason</label><input id="reanchor-reason" name="replacementReason" class="input" value="owner_manual_reanchor" required></div></div><div class="workflow-preview" data-workflow-preview>Preview the old and proposed anchors before applying.</div></div><div class="modal-footer"><button class="button" type="button" data-close-dialog>Cancel</button><button class="button" type="submit">Preview</button><button class="button primary" type="button" data-reanchor-apply hidden>Apply re-anchor</button></div></form></dialog>`;
}

function mergeDialog() {
  return `<dialog id="merge-dialog" class="modal"><form class="modal-card" id="merge-form"><div class="modal-header"><div><h2>Merge duplicate annotations</h2><p>Sources remain immutable evidence; the canonical record receives the previewed combined fields.</p></div><button class="button ghost" type="button" data-close-dialog aria-label="Close">×</button></div><div class="modal-body stack"><div class="workflow-preview" data-merge-summary></div><div class="workflow-preview" data-workflow-preview>Preview required before apply.</div></div><div class="modal-footer"><button class="button" type="button" data-close-dialog>Cancel</button><button class="button" type="submit">Preview merge</button><button class="button primary" type="button" data-merge-apply hidden>Apply merge</button></div></form></dialog>`;
}

function splitDialog() {
  return `<dialog id="split-dialog" class="modal"><form class="modal-card" id="split-form"><div class="modal-header"><div><h2>Split annotation</h2><p>The source remains preserved. This creates one reviewed child with explicit provenance.</p></div><button class="button ghost" type="button" data-close-dialog aria-label="Close">×</button></div><div class="modal-body stack"><div class="field"><label for="split-title">Child title</label><input id="split-title" name="title" class="input" required></div><div class="field"><label for="split-observation">Child observation</label><textarea id="split-observation" name="observation" class="textarea" required></textarea></div><div class="field"><label for="split-anchor-policy">Anchor policy</label><select id="split-anchor-policy" name="anchorPolicy" class="select"><option value="copied-current">Copy current anchor as unresolved evidence</option><option value="page-fallback">Page fallback</option></select></div><div class="workflow-preview" data-workflow-preview>Preview required before apply.</div></div><div class="modal-footer"><button class="button" type="button" data-close-dialog>Cancel</button><button class="button" type="submit">Preview split</button><button class="button primary" type="button" data-split-apply hidden>Apply split</button></div></form></dialog>`;
}

function importDialog() {
  return `<dialog id="import-dialog" class="modal"><form class="modal-card" id="import-form"><div class="modal-header"><div><h2>Portable import</h2><p>Strict JSON preview is non-mutating. Imported content remains untrusted and cannot import verification or external-write authority.</p></div><button class="button ghost" type="button" data-close-dialog aria-label="Close">×</button></div><div class="modal-body stack"><div class="field"><label for="import-json">Feedback Layer JSON export</label><textarea id="import-json" name="document" class="textarea mono" required rows="12"></textarea></div><div class="workflow-preview" data-workflow-preview>Preview required before apply.</div></div><div class="modal-footer"><button class="button" type="button" data-close-dialog>Cancel</button><button class="button" type="submit">Preview import</button><button class="button primary" type="button" data-import-apply hidden>Apply import</button></div></form></dialog>`;
}

function workflowKey(prefix) {
  return `${prefix}_${globalThis.crypto.randomUUID().replaceAll('-', '')}`;
}

function wireWorkflowDialogs(main) {
  const reanchorForm = document.querySelector('#reanchor-form');
  reanchorForm.onsubmit = async (event) => {
    event.preventDefault();
    const values = new FormData(reanchorForm);
    const body = { projectId: state.projectId, expectedRevision: state.annotation.revision, expectedAnchorRevision: state.annotation.anchor.revision,
      replacementReason: values.get('replacementReason'), replacementSource: 'owner', anchor: { anchorType: 'element', stableId: values.get('stableId'), role: values.get('role'), accessibleName: values.get('accessibleName'), route: values.get('route'), health: 'manual' } };
    try {
      state.reanchorPreview = (await api(`/api/annotations/${state.annotation.id}/reanchor-preview`, { method: 'POST', body })).preview;
      reanchorForm.dataset.request = JSON.stringify(body);
      reanchorForm.querySelector('[data-workflow-preview]').textContent = `${state.reanchorPreview.lifecycleEffect.from} → ${state.reanchorPreview.lifecycleEffect.to}; anchor revision ${state.reanchorPreview.anchorRevision} will be preserved in immutable history.`;
      reanchorForm.querySelector('[data-reanchor-apply]').hidden = false;
    } catch (error) { toast(error.message, 'error'); }
  };
  reanchorForm.querySelector('[data-reanchor-apply]').onclick = async () => {
    try {
      const body = { ...JSON.parse(reanchorForm.dataset.request), previewDigest: state.reanchorPreview.previewDigest };
      state.annotation = (await api(`/api/annotations/${state.annotation.id}/reanchor-apply`, { method: 'POST', body })).annotation;
      document.querySelector('#reanchor-dialog').close(); toast('Anchor replaced; prior evidence remains in history.', 'success'); await renderInbox(main);
    } catch (error) { toast(error.message, 'error'); }
  };

  const mergeForm = document.querySelector('#merge-form');
  mergeForm.onsubmit = async (event) => {
    event.preventDefault();
    const annotationIds = [...state.mergeSelection].sort();
    const canonicalId = annotationIds.includes(state.annotation?.id) ? state.annotation.id : annotationIds[0];
    try {
      state.mergePreview = (await api('/api/annotations/merge-preview', { method: 'POST', body: { projectId: state.projectId, annotationIds, canonicalId } })).preview;
      mergeForm.dataset.idempotencyKey = workflowKey('merge');
      mergeForm.querySelector('[data-workflow-preview]').textContent = `Canonical ${canonicalId}; ${state.mergePreview.sourceIds.length} sources; resulting lifecycle ${state.mergePreview.combined.status}. Notes and attachments stay attributed to each source.`;
      mergeForm.querySelector('[data-merge-apply]').hidden = false;
    } catch (error) { toast(error.message, 'error'); }
  };
  mergeForm.querySelector('[data-merge-apply]').onclick = async () => {
    try {
      await api('/api/annotations/merge-apply', { method: 'POST', body: { projectId: state.projectId, annotationIds: state.mergePreview.sourceIds, canonicalId: state.mergePreview.canonicalId, previewDigest: state.mergePreview.previewDigest, idempotencyKey: mergeForm.dataset.idempotencyKey } });
      state.mergeSelection.clear(); state.annotation = null; document.querySelector('#merge-dialog').close(); toast('Merge applied without deleting source annotations.', 'success'); await renderInbox(main);
    } catch (error) { toast(error.message, 'error'); }
  };

  const splitForm = document.querySelector('#split-form');
  splitForm.onsubmit = async (event) => {
    event.preventDefault(); const values = new FormData(splitForm);
    const children = [{ title: values.get('title'), observation: values.get('observation'), anchorPolicy: values.get('anchorPolicy') }];
    try {
      state.splitPreview = (await api(`/api/annotations/${state.annotation.id}/split-preview`, { method: 'POST', body: { projectId: state.projectId, children } })).preview;
      splitForm.dataset.children = JSON.stringify(children); splitForm.dataset.idempotencyKey = workflowKey('split');
      splitForm.querySelector('[data-workflow-preview]').textContent = `Source revision ${state.splitPreview.sourceRevision} remains preserved. Child anchor policy: ${state.splitPreview.children[0].anchorPolicy}; attachments remain source references.`;
      splitForm.querySelector('[data-split-apply]').hidden = false;
    } catch (error) { toast(error.message, 'error'); }
  };
  splitForm.querySelector('[data-split-apply]').onclick = async () => {
    try {
      await api(`/api/annotations/${state.annotation.id}/split-apply`, { method: 'POST', body: { projectId: state.projectId, children: JSON.parse(splitForm.dataset.children), previewDigest: state.splitPreview.previewDigest, idempotencyKey: splitForm.dataset.idempotencyKey } });
      document.querySelector('#split-dialog').close(); toast('Split child created; source annotation remains preserved.', 'success'); await renderInbox(main);
    } catch (error) { toast(error.message, 'error'); }
  };

  const importForm = document.querySelector('#import-form');
  importForm.onsubmit = async (event) => {
    event.preventDefault();
    try {
      state.importDocument = JSON.parse(new FormData(importForm).get('document'));
      state.importPreview = (await api('/api/import/preview', { method: 'POST', body: { projectId: state.projectId, document: state.importDocument } })).preview;
      importForm.dataset.idempotencyKey = workflowKey('import');
      importForm.querySelector('[data-workflow-preview]').textContent = `${state.importPreview.counts.create} create, ${state.importPreview.counts.reuse} reuse, ${state.importPreview.counts.remap} deterministic remap. Imported lifecycle verification and external-write authority: none.`;
      importForm.querySelector('[data-import-apply]').hidden = false;
    } catch (error) { state.importPreview = null; toast(error.message, 'error'); }
  };
  importForm.querySelector('[data-import-apply]').onclick = async () => {
    try {
      await api('/api/import/apply', { method: 'POST', body: { projectId: state.projectId, document: state.importDocument, previewDigest: state.importPreview.previewDigest, idempotencyKey: importForm.dataset.idempotencyKey } });
      document.querySelector('#import-dialog').close(); state.annotation = null; toast('Portable import applied atomically.', 'success'); await renderInbox(main);
    } catch (error) { toast(error.message, 'error'); }
  };
}

function openNewAnnotation() {
  if (!state.projectId) { location.hash = 'projects'; return; }
  document.querySelector('#new-annotation-dialog').showModal();
}

function wireDialogs() {
  document.querySelectorAll('[data-close-dialog]').forEach((button) => button.addEventListener('click', () => button.closest('dialog')?.close()));
  const newForm = document.querySelector('#new-annotation-form');
  newForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state.projectId) return;
    const form = new FormData(newForm);
    try {
      const payload = await api('/api/annotations', { method: 'POST', body: {
        projectId: state.projectId, observation: form.get('observation'), title: form.get('title'), kind: form.get('kind'), priority: form.get('priority'), route: form.get('route'),
        anchorHealth: 'manual', anchor: { anchorType: 'project', route: form.get('route'), health: 'manual' },
      } });
      state.annotation = payload.annotation;
      newForm.reset(); document.querySelector('#new-annotation-dialog').close();
      toast('Annotation captured.', 'success'); location.hash = 'inbox';
      if (state.view === 'inbox') await renderView();
    } catch (error) { toast(error.message, 'error'); }
  });

  const verifyForm = document.querySelector('#verify-form');
  verifyForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state.annotation) return;
    const form = new FormData(verifyForm);
    try {
      state.annotation = (await api(`/api/annotations/${state.annotation.id}/verify?projectId=${state.projectId}`, { method: 'POST', body: { expectedRevision: state.annotation.revision, result: form.get('result'), note: form.get('note') } })).annotation;
      verifyForm.reset(); document.querySelector('#verify-dialog').close(); toast('Verification recorded.', 'success'); await renderView();
    } catch (error) { toast(error.message, 'error'); }
  });

  const sessionForm = document.querySelector('#session-form');
  sessionForm?.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state.projectId) return;
    const form = new FormData(sessionForm);
    try {
      await api('/api/sessions', { method: 'POST', body: { projectId: state.projectId, objective: form.get('objective'), route: form.get('route'), environment: { source: 'dashboard' } } });
      sessionForm.reset(); document.querySelector('#session-dialog').close(); toast('Feedback session started.', 'success'); await renderView();
    } catch (error) { toast(error.message, 'error'); }
  });
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(reader.error || new Error('Unable to read file.'));
    reader.readAsDataURL(file);
  });
}

const modalStyles = document.createElement('style');
modalStyles.textContent = `
  .modal { border: 0; padding: 0; border-radius: 16px; width: min(620px, calc(100vw - 28px)); box-shadow: var(--shadow-lg); color: var(--text); }
  .modal::backdrop { background: rgba(15, 23, 42, .52); backdrop-filter: blur(2px); }
  .modal-card { display: grid; max-height: min(760px, calc(100vh - 40px)); }
  .modal-header { padding: 20px 22px; border-bottom: 1px solid var(--border); display: flex; justify-content: space-between; gap: 18px; align-items: flex-start; }
  .modal-header h2 { margin: 0; font-size: 19px; letter-spacing: -.025em; }
  .modal-header p { margin: 5px 0 0; color: var(--text-muted); font-size: 12px; }
  .modal-header .button { font-size: 24px; min-width: 34px; padding: 0; }
  .modal-body { padding: 22px; overflow: auto; }
  .modal-footer { border-top: 1px solid var(--border); padding: 14px 22px; display: flex; justify-content: flex-end; gap: 9px; }
`;
document.head.append(modalStyles);

boot();

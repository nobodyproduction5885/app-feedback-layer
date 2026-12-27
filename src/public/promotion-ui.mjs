import { escapeHtml } from './dashboard-render.mjs';

export function renderPromotionWorkspace(annotation) {
  const records = annotation.promotions.map((item) => {
    const managed = item.destination === 'github-issues' && item.preview.contract === 'feedback-promotion@1';
    const failure = item.preview.failure;
    const retryAt = managed && Number.isSafeInteger(item.preview.retryNotBefore) && item.preview.retryNotBefore > 0 ? item.preview.retryNotBefore : null;
    return `<div class="promotion-record"><strong>${escapeHtml(managed ? item.preview.destination : item.destination)}</strong>
      <p>Local promotion: ${escapeHtml(item.status)}${item.preview.issue ? ` · External issue: ${escapeHtml(item.preview.issue.state)}` : ''}</p>
      ${item.externalRef ? `<p class="mono">${escapeHtml(item.externalRef)}</p>` : ''}
      ${failure ? `<p role="status">${escapeHtml(failure.code)}: ${escapeHtml(failure.message)}${failure.retryable ? ' Refresh can check for recovery.' : ' Owner reconciliation is required.'}</p>` : ''}
      ${retryAt ? `<p class="help-text">Next provider check after ${escapeHtml(new Date(retryAt).toISOString())}.</p>` : ''}
      ${managed && item.status !== 'unlinked' ? `<div class="form-actions"><button class="button" type="button" data-promotion-refresh="${escapeHtml(item.id)}">Refresh read-only</button><button class="button ghost" type="button" data-promotion-unlink="${escapeHtml(item.id)}">Unlink local reference</button></div>` : ''}</div>`;
  }).join('');
  return `<section class="detail-section promotion-workspace"><h3>GitHub issue promotion</h3>
    <p class="help-text">External issue state is not owner verification. Preview makes no external write. Unlink removes the current local reference and preserves audit history; it does not delete the GitHub issue.</p>
    <p data-promotion-readiness role="status">Checking provider readiness…</p>
    <form data-promotion-form class="stack">
      <div class="field"><label for="promotion-destination">Exact GitHub repository</label><input class="input mono" id="promotion-destination" name="destination" placeholder="owner/repository" maxlength="140" required autocomplete="off"></div>
      <div class="field"><label for="promotion-labels">Existing labels (one per line, optional)</label><textarea class="textarea" id="promotion-labels" name="labels" rows="2" maxlength="510"></textarea></div>
      <button class="button" type="submit" data-promotion-preview>Preview — no external write</button>
      <div data-promotion-preview-result hidden><p data-promotion-identity class="mono"></p><pre data-promotion-payload></pre>
        <label class="promotion-consent"><input type="checkbox" data-promotion-consent> I reviewed this exact destination and payload and authorize one GitHub issue creation or recovery.</label>
        <button class="button primary" type="button" data-promotion-confirm disabled>Confirm GitHub issue creation</button></div>
      <p data-promotion-message role="status" aria-live="polite"></p>
    </form>
    <div data-promotion-records>${records || '<p class="muted">No promotion references.</p>'}</div>
  </section>`;
}

export function wirePromotionWorkspace(root, { annotation, projectId, api, onChange }) {
  const form = root.querySelector('[data-promotion-form]');
  if (!form) return;
  const readiness = root.querySelector('[data-promotion-readiness]');
  const result = form.querySelector('[data-promotion-preview-result]');
  const consent = form.querySelector('[data-promotion-consent]');
  const confirm = form.querySelector('[data-promotion-confirm]');
  const previewButton = form.querySelector('[data-promotion-preview]');
  const message = form.querySelector('[data-promotion-message]');
  let preview = null;
  let key = null;
  let generation = 0;
  let busy = false;
  let ready = false;
  const endpoint = `/api/annotations/${annotation.id}/promotion/github-issues`;
  const updateControls = () => {
    previewButton.disabled = busy || !ready;
    confirm.disabled = busy || !ready || !preview || !consent.checked;
  };
  const invalidate = () => {
    generation++; preview = null; key = null; consent.checked = false; result.hidden = true; updateControls();
  };
  for (const field of form.querySelectorAll('[name]')) field.addEventListener('input', invalidate);
  consent.addEventListener('change', updateControls);
  updateControls();
  api('/api/promotion-providers/github-issues').then(({ readiness: value }) => {
    ready = value.writeEnabled;
    readiness.textContent = ready ? 'GitHub configured for this process. Repository access and labels are checked during preview; write permission is checked by GitHub on confirmation.' : 'GitHub unconfigured. Preview and creation require a process-local credential from the owner.';
    updateControls();
  }).catch((error) => { readiness.textContent = error.message; });
  form.addEventListener('submit', async (event) => {
    event.preventDefault(); if (busy || !ready) return;
    invalidate(); const current = generation;
    const destination = form.elements.destination.value;
    const labels = form.elements.labels.value.split('\n').map((value) => value.trim()).filter(Boolean);
    busy = true; updateControls(); message.textContent = 'Validating exact destination and rendering preview…';
    try {
      const response = await api(`${endpoint}/preview`, { method: 'POST', body: { projectId, destination, labels } });
      if (current !== generation) { message.textContent = 'Selection changed. Generate a new preview.'; return; }
      preview = response.preview; key = `promotion_${crypto.randomUUID().replaceAll('-', '')}`;
      form.querySelector('[data-promotion-identity]').textContent = `Repository: ${preview.destination}\nAnnotation revision: ${preview.annotationRevision}\nPayload SHA-256: ${preview.payloadDigest}\nExpires: ${new Date(preview.expiresAt).toISOString()}`;
      form.querySelector('[data-promotion-payload]').textContent = `Title: ${preview.payload.title}\nLabels: ${preview.payload.labels.join(', ') || '(none)'}\n\n${preview.payload.body}`;
      result.hidden = false; message.textContent = 'Preview ready. No external write occurred.';
    } catch (error) { message.textContent = error.message; }
    finally { busy = false; updateControls(); }
  });
  confirm.addEventListener('click', async () => {
    if (busy || !preview || !consent.checked) return;
    busy = true; updateControls(); message.textContent = 'Confirming the reviewed promotion…';
    const request = { projectId, confirmed: true, confirmationToken: preview.confirmationToken, previewDigest: preview.previewDigest,
      payloadDigest: preview.payloadDigest, destination: preview.destination, annotationRevision: preview.annotationRevision, idempotencyKey: key };
    try {
      const { promotion } = await api(`${endpoint}/confirm`, { method: 'POST', body: request });
      message.textContent = `Promotion ${promotion.status}. ${promotion.preview.failure?.message || 'External state does not change owner verification.'}`;
      await onChange();
    } catch (error) { message.textContent = `${error.message} Retry retains this confirmation key; an expired preview must be generated again.`; }
    finally { busy = false; updateControls(); }
  });
  for (const [attribute, action] of [['data-promotion-refresh', 'refresh'], ['data-promotion-unlink', 'unlink']]) {
    for (const button of root.querySelectorAll(`[${attribute}]`)) button.addEventListener('click', async () => {
      if (busy) return;
      busy = true; button.disabled = true; updateControls();
      try {
        await api(`/api/promotions/${button.getAttribute(attribute)}/${action}`, { method: 'POST', body: { projectId } });
        await onChange();
      } catch (error) { message.textContent = error.message; }
      finally { busy = false; button.disabled = false; updateControls(); }
    });
  }
}

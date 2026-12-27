import { installFeedbackLayer } from '/feedback-sdk.js';

const exportButton = document.querySelector('#export-button');
const exportToast = document.querySelector('#export-toast');
exportButton.addEventListener('click', () => {
  exportToast.classList.add('show');
  setTimeout(() => exportToast.classList.remove('show'), 1400);
});

document.querySelector('.sidebar-section').addEventListener('click', (event) => {
  const expanded = event.currentTarget.getAttribute('aria-expanded') === 'true';
  event.currentTarget.setAttribute('aria-expanded', String(!expanded));
  document.querySelector('.collection-list').hidden = expanded;
});

try {
  const bootstrapResponse = await fetch('/api/bootstrap');
  const bootstrap = await bootstrapResponse.json().catch(() => ({}));
  const demoProject = bootstrap.projects?.find((project) => project.key === 'feedback-layer-demo');
  if (!bootstrapResponse.ok || !demoProject) throw new Error('Demo project is unavailable.');
  await installFeedbackLayer({
    projectId: demoProject.id,
    sessionObjective: 'Review the Prompt Workspace demo experience',
    appVersion: '0.3.0-demo',
  });
} catch (error) {
  console.error('[feedback-layer-demo]', error);
  const notice = document.createElement('div');
  notice.className = 'export-toast show';
  notice.textContent = `Feedback capture unavailable: ${error.message}`;
  document.body.append(notice);
}

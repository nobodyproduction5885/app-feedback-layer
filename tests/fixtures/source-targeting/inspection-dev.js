const sdkUrl = '/inspection-sdk.js';
await import(/* @vite-ignore */ sdkUrl);

window.inspectionLoaderGeneration = (window.inspectionLoaderGeneration || 0) + 1;
window.inspectionLoaderRevision = 1;

function inspect(event) {
  const target = event.composedPath()[0];
  window.lastInspection = { case: target.getAttribute?.('data-case'), result: window.FeedbackLayer.inspectTarget(event, { development: import.meta.env.DEV }) };
  window.inspectionCount = (window.inspectionCount || 0) + 1;
}
document.addEventListener('contextmenu', inspect);
if (import.meta.hot) {
  import.meta.hot.accept();
  import.meta.hot.dispose(() => document.removeEventListener('contextmenu', inspect));
}

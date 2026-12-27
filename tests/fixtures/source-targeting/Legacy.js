import { createElement } from 'react';

// An ordinary library/createElement path has no JSX origin. Component context
// remains useful; the SDK must not borrow the enclosing JSX render location.
export function LegacyBadge({ kind }) {
  return createElement('div', { 'data-case': `legacy-${kind}`, className: 'badge' }, `Library badge ${kind}`);
}

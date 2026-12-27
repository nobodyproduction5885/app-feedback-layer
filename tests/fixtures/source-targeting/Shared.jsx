import React from 'react';

export function Wrapper() {
  return (
    <section data-case="wrapper">
      <h2 data-case="wrapper-heading">Component wrapper</h2>
      <p data-case="wrapper-body">Wrapper body</p>
    </section>
  );
}

export function SharedButton({ prefix, compact = false }) {
  return (
    <button data-case={`${prefix}-button`}>
      <span data-case={`${prefix}-label`}>Shared {prefix}</span>
      {compact ? null : <svg data-case="primary-icon" width="40" height="40" viewBox="0 0 40 40"><path data-case="primary-path" d="M10 10h20v20H10z" /></svg>}
    </button>
  );
}

export function StudyCard({ id }) {
  return (
    <article data-case={`${id}-row`}>
      <h3 data-case={`${id}-title`}>Study {id}</h3>
      <button data-case={`${id}-action`}>Review {id}</button>
    </article>
  );
}

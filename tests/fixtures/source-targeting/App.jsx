import React, { useState } from 'react';
import { SharedButton, StudyCard, Wrapper } from './Shared.jsx';
import { LegacyBadge } from './Legacy.js';

export default function App() {
  const [count, setCount] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [reversed, setReversed] = useState(false);
  const [route, setRoute] = useState(location.pathname);
  const items = ['alpha', 'beta', 'gamma', 'delta'];
  const navigate = (next) => { history.pushState({}, '', next); setRoute(next); };
  return (
    <main>
      <h1 data-case="heading">Source targeting laboratory</h1>
      <p data-case="intro">Ordinary synthetic React targets for a bounded feasibility experiment.</p>
      <em data-case="emphasis">Nested text remains its own selected element.</em>
      <a data-case="navigation" href="/details" onClick={(event) => { event.preventDefault(); navigate(route === '/' ? '/details' : '/'); }}>Change route</a>
      <button data-case="counter" data-feedback-id="lab.counter" onClick={() => setCount((value) => value + 1)}>Count</button>
      <output data-case="count">{count}</output>
      <Wrapper />
      <SharedButton prefix="primary" />
      <div className="cards">{(reversed ? [...items].reverse() : items).map((id) => <StudyCard key={id} id={id} />)}</div>
      <button onClick={() => setReversed((value) => !value)}>Reverse items</button>
      <SharedButton prefix="secondary" compact />
      <button data-case="toggle" onClick={() => setExpanded((value) => !value)}>Toggle details</button>
      {expanded ? <p data-case="conditional">Expanded details</p> : <p data-case="conditional">Collapsed details</p>}
      <footer><small data-case="small">Synthetic footer</small><strong data-case="strong">End of ordinary content</strong></footer>
      <button data-case="semantic" data-feedback-id="lab.help" aria-label="Open help">Help</button>
      <LegacyBadge kind="one" />
      <LegacyBadge kind="two" />
      <div dangerouslySetInnerHTML={{ __html: '<button data-case="html-island">Uninstrumented HTML island</button>' }} />
      <button data-case="private" data-feedback-private>Private synthetic surface</button>
      <p className="route">Current route: {route}</p>
    </main>
  );
}

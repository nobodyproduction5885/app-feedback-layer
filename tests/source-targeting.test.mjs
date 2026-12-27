import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { feedbackSourceTargeting } from '../src/development/vite-source-targeting.mjs';

test('source instrumentation is disabled before config and in every production/build configuration', async () => {
  const plugin = feedbackSourceTargeting();
  assert.equal(plugin.apply, 'serve');
  assert.equal(await plugin.transform('synthetic', '/src/App.jsx'), null);
  for (const [command, isProduction] of [['build', true], ['build', false], ['serve', true]]) {
    plugin.configResolved({ command, isProduction, root: process.cwd() });
    assert.equal(await plugin.transform('synthetic', path.resolve('src/App.jsx')), null);
  }
  assert.throws(() => plugin.configResolved({ command: 'serve', isProduction: false, root: process.cwd() }), /consumer Babel/);
});

test('source instrumentation restricts files and produces exact one-based intrinsic JSX origins', async () => {
  let options;
  const plugin = feedbackSourceTargeting({ transformAsync: async (code, opts) => { options = opts; return { code, map: {} }; } });
  plugin.configResolved({ command: 'serve', isProduction: false, root: process.cwd() });
  for (const file of ['src/App.js', 'src/App.jsx?raw', 'node_modules/pkg/App.jsx', '../external/App.jsx']) {
    assert.equal(await plugin.transform('synthetic', path.resolve(file)), null);
  }
  await plugin.transform('synthetic', path.resolve('src/App.tsx'));
  assert.deepEqual(options.parserOpts.plugins, ['jsx', 'typescript']);
  assert.equal(options.babelrc, false);
  assert.equal(options.configFile, false);
  assert.equal(options.sourceFileName, 'src/App.tsx');
  const types = {
    isJSXIdentifier: (node) => node.type === 'JSXIdentifier',
    isJSXAttribute: (node) => node.type === 'JSXAttribute',
    jsxAttribute: (name, value) => ({ type: 'JSXAttribute', name, value }),
    jsxIdentifier: (name) => ({ type: 'JSXIdentifier', name }),
    stringLiteral: (value) => ({ value }),
    jsxExpressionContainer: (expression) => ({ expression }),
  };
  const visit = options.plugins[0]({ types }).visitor.JSXOpeningElement;
  const node = { name: types.jsxIdentifier('button'), attributes: [{ type: 'JSXSpreadAttribute' }], loc: { start: { line: 9, column: 4 } } };
  visit({ node });
  assert.deepEqual(JSON.parse(node.attributes.at(-1).value.expression.value), ['src/App.tsx', 9, 5]);
  assert.throws(() => visit({ node }), /reserved/);
  for (const name of ['SharedButton', 'Fragment']) {
    const wrapper = { ...node, name: types.jsxIdentifier(name), attributes: [] };
    visit({ node: wrapper });
    assert.equal(wrapper.attributes.length, 0);
  }
  await plugin.transform('synthetic', path.resolve('src/App.jsx'));
  assert.deepEqual(options.parserOpts.plugins, ['jsx']);
  const nested = feedbackSourceTargeting({ repositoryRoot: process.cwd(), transformAsync: async (_code, opts) => { options = opts; return { code: '', map: {} }; } });
  nested.configResolved({ command: 'serve', isProduction: false, root: path.resolve('web') });
  await nested.transform('synthetic', path.resolve('web/src/App.jsx'));
  assert.equal(options.sourceFileName, 'web/src/App.jsx');
});

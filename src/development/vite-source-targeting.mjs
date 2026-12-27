import path from 'node:path';

// Optional consumer-side development tooling. Babel is supplied by the consumer;
// Feedback Layer's service and SDK keep their dependency-free runtime.
export function feedbackSourceTargeting({ transformAsync, repositoryRoot } = {}) {
  let enabled = false;
  let root;
  return {
    name: 'feedback-layer-source-targeting',
    enforce: 'pre',
    apply: 'serve',
    configResolved(config) {
      enabled = config.command === 'serve' && !config.isProduction;
      root = repositoryRoot || config.root;
      if (enabled && typeof transformAsync !== 'function') {
        throw new Error('Source targeting requires the consumer Babel transformAsync function.');
      }
    },
    async transform(code, id) {
      if (!enabled || !/\.[jt]sx$/.test(id)) return null;
      const relative = path.relative(root, id).split(path.sep).join('/');
      if (!relative || relative.length > 400 || relative.startsWith('../') || path.isAbsolute(relative) ||
          relative.split('/').some((part) => part === 'node_modules' || !/^[a-zA-Z0-9_@().+ -]+$/.test(part))) return null;
      const result = await transformAsync(code, {
        filename: id,
        sourceFileName: relative,
        configFile: false,
        babelrc: false,
        sourceMaps: true,
        parserOpts: { sourceType: 'module', plugins: id.endsWith('.tsx') ? ['jsx', 'typescript'] : ['jsx'] },
        plugins: [({ types: t }) => ({
          visitor: {
            JSXOpeningElement(nodePath) {
              const node = nodePath.node;
              // Only the exact intrinsic render site; never pass origins through
              // component props or guess that an ancestor rendered a child.
              if (!t.isJSXIdentifier(node.name) || !/^[a-z]/.test(node.name.name) || !node.loc) return;
              const attribute = 'data-feedback-source';
              if (node.attributes.some((item) => t.isJSXAttribute(item) && item.name.name === attribute)) {
                throw new Error('data-feedback-source is reserved for development instrumentation.');
              }
              const origin = JSON.stringify([relative, node.loc.start.line, node.loc.start.column + 1]);
              // Last attribute wins over spreads. Consumer props cannot silently
              // replace the exact intrinsic render location.
              node.attributes.push(t.jsxAttribute(t.jsxIdentifier(attribute), t.jsxExpressionContainer(t.stringLiteral(origin))));
            },
          },
        })],
      });
      return { code: result.code, map: result.map };
    },
  };
}

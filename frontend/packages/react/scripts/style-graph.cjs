const { readFileSync } = require('node:fs');
const { dirname, relative, resolve, sep } = require('node:path');

// Each Rslib entry is built independently. Expand only our unconditional local
// imports, preserving dependency order and the original base of asset URLs.
module.exports = function styleGraph(source) {
  const root = this.resourcePath;
  const visited = new Set([root]);
  const expand = (file, css) =>
    css
      .replace(/url\((['"]?)(\.\.?\/[^)'"]+)\1\)/g, (_, quote, url) => {
        const path = relative(dirname(root), resolve(dirname(file), url));
        return 'url("' + './' + path.split(sep).join('/') + '")';
      })
      .replace(
        /^@import[ \t]+['"](\.[^'"]+\.css)['"]\s*;[ \t]*\r?$/gm,
        (_, path) => {
          const dependency = resolve(dirname(file), path);
          if (visited.has(dependency)) return '';
          visited.add(dependency);
          this.addDependency(dependency);
          return expand(dependency, readFileSync(dependency, 'utf8'));
        },
      );
  return expand(root, source);
};

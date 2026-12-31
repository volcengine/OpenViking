// Node 22 cannot infer named exports from Arco's CommonJS barrel. Ark also
// references an ESM directory that browser bundlers resolve. Use the same
// installed CommonJS implementation for both paths in DOM tests.
export function resolve(specifier, context, next) {
  if (/^prismjs\/components\/prism-[\w-]+$/.test(specifier)) {
    return next(`${specifier}.js`, context);
  }
  if (specifier === '@arco-design/web-react') {
    return {
      url: new URL('./arco-node-exports.mjs', import.meta.url).href,
      shortCircuit: true,
    };
  }
  if (specifier === '@arco-design/web-react/es/ConfigProvider') {
    return {
      url: new URL('./arco-config-provider.mjs', import.meta.url).href,
      shortCircuit: true,
    };
  }
  if (specifier === 'yet-another-react-lightbox/styles.css') {
    // Node has no stylesheet loader. Resolve the real asset before skipping its visual side effect.
    return next(specifier, context).then(() => ({
      url: 'data:text/javascript,export default undefined',
      shortCircuit: true,
    }));
  }
  if (specifier === '@arco-design/web-react/es/Dropdown') {
    return {
      url: new URL('./arco-dropdown.mjs', import.meta.url).href,
      shortCircuit: true,
    };
  }
  return next(specifier, context);
}

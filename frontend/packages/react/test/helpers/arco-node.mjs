// Ark's browser build points to Arco's ESM directory. For Node DOM tests,
// resolve the same ConfigProvider used by Arco's CommonJS package entry.
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@arco-design/web-react/es/ConfigProvider') {
      return {
        url: new URL('./arco-config-provider.mjs', import.meta.url).href,
        shortCircuit: true,
      };
    }
    return next(specifier, context);
  },
});

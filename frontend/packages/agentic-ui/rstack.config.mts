import { pluginLess } from '@rsbuild/plugin-less';
import { pluginReact } from '@rsbuild/plugin-react';
import { pluginSvgr } from '@rsbuild/plugin-svgr';
import { define } from 'rstack';

define.test({
  globals: true,
  testEnvironment: 'happy-dom',
  include: ['test/**/*.test.{ts,tsx}'],
  plugins: [
    pluginReact(),
    pluginLess(),
    pluginSvgr({ mixedImport: true }),
  ],
});

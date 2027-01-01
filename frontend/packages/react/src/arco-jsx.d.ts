import type { JSX as ReactJSX } from 'react';

declare global {
  // Arco 2.x still references the global JSX.Element removed by React 19.
  namespace JSX {
    type Element = ReactJSX.Element;
  }
}

import '@arco-design/web-react/es/_util/react-19-adapter';
import { useDark } from '@rspress/core/runtime';
import { useLayoutEffect } from 'react';

export default function ArcoTheme() {
  const dark = useDark();

  useLayoutEffect(() => {
    if (dark) {
      document.body.setAttribute('arco-theme', 'dark');
    } else {
      document.body.removeAttribute('arco-theme');
    }
    return () => document.body.removeAttribute('arco-theme');
  }, [dark]);

  return null;
}

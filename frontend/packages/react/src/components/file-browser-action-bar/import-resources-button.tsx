import type { Ref } from 'react';
import { Button, type ButtonProps } from '@arco-design/web-react';
import { useImperativeHandle, useRef } from 'react';
import { useExposureRef } from '../../shared/analytics/use-exposure.js';

/** Keep collection on the mounted native button even if a host clones its ref. */
export const ImportResourcesButton = function ImportResourcesButton({
  ref,
  ...props
}: ButtonProps & { ref?: Ref<HTMLButtonElement> }) {
  const button = useRef<HTMLButtonElement>(null);
  const exposure = useExposureRef('file_browser_import_resources_show', button);
  useImperativeHandle(ref, () => button.current!, []);
  return <Button {...props} ref={exposure} />;
};

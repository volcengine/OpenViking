import { OpenVikingProvider } from '@openviking/react/client';
import { FileBrowser } from '@openviking/react';
import '@openviking/react/modules/file-browser/style.css';
import { DEMO_PREVIEW_FILE, offlineFetch } from '#file-browser-basic-data';

export default function FileBrowserLocal() {
  return (
    <OpenVikingProvider fetch={offlineFetch}>
      <div style={{ height: 'clamp(440px, 68vh, 640px)' }}>
        <FileBrowser readOnly defaultUri={DEMO_PREVIEW_FILE} />
      </div>
    </OpenVikingProvider>
  );
}

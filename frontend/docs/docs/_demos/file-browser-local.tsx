import { OpenVikingProvider } from '@openviking/react/client';
import { FileBrowser } from '@openviking/react';
import '@openviking/react/modules/file-browser/style.css';
import { DEMO_PREVIEW_FILE, offlineFetch } from '#file-browser-basic-data';

export default function FileBrowserLocal() {
  return (
    <OpenVikingProvider fetch={offlineFetch}>
      <div style={{ height: 800 }}>
        <FileBrowser readOnly defaultUri={DEMO_PREVIEW_FILE} />
      </div>
    </OpenVikingProvider>
  );
}

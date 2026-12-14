import { OpenVikingProvider } from '@openviking/react/client';
import { FileBrowser } from '@openviking/react';
import '@openviking/react/modules/file-browser/style.css';
import { offlineFetch } from '#file-browser-basic-data';

export default function FileBrowserLocal() {
  return (
    <OpenVikingProvider fetch={offlineFetch}>
      <div style={{ height: 460 }}>
        <FileBrowser readOnly />
      </div>
    </OpenVikingProvider>
  );
}

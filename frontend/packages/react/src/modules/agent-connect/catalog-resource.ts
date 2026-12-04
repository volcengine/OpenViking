import {
  agentConnectAssetsUrl,
  type AgentConnectCatalogState,
} from '../../components/agent-connect/catalog.js';
import type { LanguageType } from '../../i18n/instance.js';
import enCatalog from './catalogs/en.json';
import zhCatalog from './catalogs/zh.json';
import { parseAgentConnectCatalog } from './parse-catalog.js';

const loading: AgentConnectCatalogState = { status: 'loading' };
const failed: AgentConnectCatalogState = { status: 'failed' };
const cacheTtl = 5 * 60_000;
const bundledCatalogs = { en: enCatalog, zh: zhCatalog };

function createCatalogResource(language: LanguageType) {
  const url = `${agentConnectAssetsUrl}${language}/agent-connect.v1.json`;
  const listeners = new Set<() => void>();
  let state = loading as AgentConnectCatalogState;
  let pending = false;
  let expiresAt = 0;

  function publish(next: AgentConnectCatalogState) {
    state = next;
    listeners.forEach((listener) => listener());
  }

  async function load(keepVisible = false) {
    if (pending) {
      return;
    }
    pending = true;
    if (!keepVisible) {
      publish(loading);
    }
    let receivedResponse = false;
    try {
      const response = await fetch(url, {
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      receivedResponse = true;
      if (!response.ok) {
        throw new Error(`Agent Connect catalog: ${response.status}`);
      }
      const catalog = parseAgentConnectCatalog(await response.json());
      expiresAt = Date.now() + cacheTtl;
      publish({ status: 'ready', catalog });
    } catch (error) {
      if (keepVisible) return;
      // Only transport failures before a response use the official snapshot.
      if (
        !receivedResponse &&
        (error instanceof TypeError ||
          (error instanceof DOMException && error.name === 'TimeoutError'))
      ) {
        const catalog = parseAgentConnectCatalog(bundledCatalogs[language]);
        expiresAt = Date.now() + cacheTtl;
        publish({ status: 'ready', catalog });
      } else {
        publish(failed);
      }
    } finally {
      pending = false;
    }
  }

  return {
    getSnapshot: () => state,
    getServerSnapshot: () => loading,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (state.status === 'ready') {
        if (Date.now() >= expiresAt) {
          void load(true);
        }
      } else if (state.status === 'loading' || listeners.size === 1) {
        void load();
      }
      return () => {
        listeners.delete(listener);
      };
    },
    retry: () => void load(),
  };
}

export const agentConnectCatalogResources = {
  en: createCatalogResource('en'),
  zh: createCatalogResource('zh'),
} satisfies Record<LanguageType, ReturnType<typeof createCatalogResource>>;

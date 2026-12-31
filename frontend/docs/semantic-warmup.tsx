import { useEffect } from 'react';
import {
  preloadDocsSemanticCorpus,
  warmupSemanticWorker,
} from './semantic/semantic-client';

function detectDocsLang(): 'zh' | 'en' {
  if (typeof window === 'undefined') return 'zh';
  return /^\/(?:ui\/)?en(?:\/|$)/.test(window.location.pathname) ? 'en' : 'zh';
}

export default function SemanticWarmup() {
  useEffect(() => {
    const start = () => {
      warmupSemanticWorker();
      void preloadDocsSemanticCorpus(detectDocsLang());
    };
    const timer = window.setTimeout(start, 50);
    return () => window.clearTimeout(timer);
  }, []);

  return null;
}

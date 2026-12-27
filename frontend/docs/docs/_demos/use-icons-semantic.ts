import { useEffect, useRef, useState } from 'react';
import {
  getSemanticStatus,
  querySemanticCorpus,
  registerSemanticCorpus,
  subscribeSemanticStatus,
  warmupSemanticWorker,
  type SemanticSearchStatus,
} from '../../semantic/semantic-client';
import type { SearchableIconDoc } from './icons-search';
import staticVectors from './icons-vectors.json';

export type { SemanticSearchStatus };

const ICONS_CORPUS = 'icons';

export function useIconsSemanticSearch(
  docs: readonly SearchableIconDoc[],
  query: string,
): {
  status: SemanticSearchStatus;
  scores: ReadonlyMap<string, number> | null;
} {
  const [status, setStatus] = useState<SemanticSearchStatus>(getSemanticStatus);
  const [scores, setScores] = useState<ReadonlyMap<string, number> | null>(
    null,
  );
  const activeIdRef = useRef(0);
  const docsRef = useRef(docs);
  docsRef.current = docs;

  useEffect(() => {
    const unsubscribe = subscribeSemanticStatus(setStatus);
    const fallbackDocs = docsRef.current.map((doc) => ({
      id: doc.id,
      text: doc.semanticText,
    }));
    const validStatic =
      staticVectors.ids.length === fallbackDocs.length ? staticVectors : null;
    registerSemanticCorpus(ICONS_CORPUS, validStatic, fallbackDocs);
    const timer = window.setTimeout(() => warmupSemanticWorker(), 50);
    return () => {
      window.clearTimeout(timer);
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed || status !== 'ready') {
      activeIdRef.current = 0;
      setScores(null);
      return undefined;
    }
    const requestSeq = activeIdRef.current + 1;
    activeIdRef.current = requestSeq;
    const timer = window.setTimeout(() => {
      void querySemanticCorpus(ICONS_CORPUS, trimmed).then((nextScores) => {
        if (activeIdRef.current === requestSeq) {
          setScores(nextScores.size > 0 ? nextScores : null);
        }
      });
    }, 120);
    return () => window.clearTimeout(timer);
  }, [query, status]);

  return { status, scores };
}

import { useTrack } from '../../shared/analytics/use-track.js';
import { useCallback, useEffect, useRef, useState } from 'react';
import { writeTextToClipboard } from '../../shared/clipboard.js';
import { COPY_FEEDBACK_MS } from '../../shared/path-copy-button/use-copy-feedback.js';

/** 提交阶段切断过期结果；每个复制按钮拥有独立的反馈和请求状态。 */
export function useAgentConnectCopy(
  text: string,
  onCopy?: (text: string) => void,
  target: 'instructions' | 'code_block' = 'code_block',
) {
  const track = useTrack();
  const [status, setStatus] = useState<
    'idle' | 'pending' | 'copied' | 'failed'
  >('idle');
  const pending = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // The result timer belongs to this mounted instructions or code block.
  useEffect(() => () => clearTimeout(timer.current), []);
  const showFeedback = (result: 'copied' | 'failed') => {
    clearTimeout(timer.current);
    setStatus(result);
    timer.current = setTimeout(() => setStatus('idle'), COPY_FEEDBACK_MS);
  };
  const mounted = useRef(false);
  const setRoot = useCallback((node: HTMLElement | null) => {
    mounted.current = node !== null;
  }, []);

  async function copy() {
    if (pending.current) return;
    track(`agent_connect_${target}_copy_click`);
    pending.current = true;
    clearTimeout(timer.current);
    setStatus('pending');
    try {
      await writeTextToClipboard(text);
    } catch {
      track(`agent_connect_${target}_copy_fail`);
      if (mounted.current) showFeedback('failed');
      return;
    } finally {
      pending.current = false;
    }
    track(`agent_connect_${target}_copy_success`);
    if (!mounted.current) return;
    showFeedback('copied');
    onCopy?.(text);
  }

  return { status, setRoot, copy };
}

import { useEffect, useMemo, useState } from 'react';
import type { ContentRendererProps } from '@openviking/agentic-ui/file-viewer/core';
import { Prism } from '../../shared/prism-language.js';
import 'prismjs/components/prism-json.js';
import { resolveJsonPreviewLabels } from './file-preview-labels.js';
import {
  visibleJsonPreviewLines,
  type JsonPreviewModel,
} from './json-preview-model.js';

function renderJsonToken(token: string | Prism.Token, index: number) {
  if (typeof token === 'string') {
    return token;
  }
  const classes = [token.type, ...[token.alias ?? []].flat()];
  return (
    <span
      className={classes
        .map((name) => `ov-file-preview__token--${name}`)
        .join(' ')}
      key={index}
    >
      {[token.content].flat().map(renderJsonToken)}
    </span>
  );
}

export function JsonPreview({
  fileName,
  model,
  onLoadingChange,
  onViewerStateChange,
  registerHandle,
}: Pick<
  ContentRendererProps,
  | 'fileName'
  | 'locale'
  | 'onLoadingChange'
  | 'onViewerStateChange'
  | 'registerHandle'
> & {
  model: JsonPreviewModel;
}) {
  const [collapsed, setCollapsed] = useState(
    () => new Set(model.defaultCollapsed),
  );
  // useEffect 必要性：自定义渲染器需在 DOM 提交后把就绪状态和空句柄同步给 Ark FileViewer；
  // 渲染阶段调用会更新父组件，且没有可替代的声明式接口。回调不建立订阅或资源，依赖变化时
  // 重新上报即可，卸载时无需清理。
  useEffect(() => {
    onLoadingChange?.(null);
    onViewerStateChange({ viewMode: 'preview' });
    registerHandle(null);
  }, [onLoadingChange, onViewerStateChange, registerHandle]);
  const lines = useMemo(() => {
    const grammar = Prism.languages.json;
    return visibleJsonPreviewLines(model, collapsed).map((line) => {
      const isCollapsed = collapsed.has(line.lineNumber - 1);
      const text = (isCollapsed ? line.collapsedText : line.text) || ' ';
      return {
        line,
        isCollapsed,
        content: grammar
          ? Prism.tokenize(text, grammar).map(renderJsonToken)
          : text,
      };
    });
  }, [collapsed, model]);
  const labels = resolveJsonPreviewLabels();
  const action = (expanded: boolean, lineNumber: number) =>
    expanded ? labels.collapseLine(lineNumber) : labels.expandLine(lineNumber);

  return (
    <div
      aria-label={fileName}
      className="ov-file-preview__json"
      data-file-preview-json="true"
      role="region"
    >
      {lines.map(({ line, isCollapsed, content }) => {
        const index = line.lineNumber - 1;
        const foldable = line.closeLine !== undefined;
        return (
          <div
            className="ov-file-preview__json-line"
            data-line={line.lineNumber}
            key={line.lineNumber}
          >
            <span aria-hidden="true" className="ov-file-preview__json-gutter">
              {line.lineNumber}
            </span>
            {foldable ? (
              <button
                aria-label={action(!isCollapsed, line.lineNumber)}
                aria-expanded={!isCollapsed}
                className="ov-file-preview__json-toggle"
                onClick={() =>
                  setCollapsed((current) => {
                    const next = new Set(current);
                    if (next.has(index)) {
                      next.delete(index);
                    } else {
                      next.add(index);
                    }
                    return next;
                  })
                }
                type="button"
              >
                <span aria-hidden="true">›</span>
              </button>
            ) : (
              <span className="ov-file-preview__json-toggle-spacer" />
            )}
            <code className="ov-file-preview__json-code">{content}</code>
          </div>
        );
      })}
    </div>
  );
}

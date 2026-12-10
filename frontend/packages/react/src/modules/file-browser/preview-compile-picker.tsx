import { useEffect, useState } from 'react';
import { useOvClient } from '../../client/provider.js';
import type { OvRequestOptions } from '../../client/types.js';
import { ContextPicker } from '../../components/context-picker/context-picker.js';
import type { ContextPickerProps } from '../../components/context-picker/types.js';
import { fileTypeIcon } from './fs-icon.js';
import { useFsTree } from './use-fs-tree.js';

export function PreviewCompilePicker({
  field,
  requestOptions,
  ...props
}: Omit<ContextPickerProps, 'rows'> & {
  field: 'from' | 'skill';
  requestOptions?: OvRequestOptions;
}) {
  const [initialExpandedUri] = useState(() => props.value[0]?.uri);
  const tree = useFsTree({
    client: useOvClient(),
    rootUri: 'viking://',
    defaultExpandedUri: initialExpandedUri,
    requestOptions,
  });
  const ready = !tree.isInitializing && tree.isReady;
  // 首次加载用 loadingFallback 顶替行列表；已经出过行之后的重新初始化不再
  // 退回加载态，否则行、展开状态和滚动位置会一起消失，看起来像整棵树被重载。
  //
  // The first load uses loadingFallback instead of rows. A re-initialization
  // after rows were committed must not fall back to it: that would drop rows,
  // expansion and scroll position, which reads as a full tree reload.
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (ready) setShown(true);
  }, [ready]);
  return (
    <ContextPicker
      {...props}
      renderRowIcon={props.renderRowIcon ?? ((row) => fileTypeIcon(row.name))}
      className={['ov-compile-picker', props.className]
        .filter(Boolean)
        .join(' ')}
      rows={tree.rows.map((row) =>
        row.kind !== 'entry'
          ? row
          : {
              ...row,
              selectable:
                row.selectable !== false &&
                !row.disabled &&
                (row.type === 'directory' ||
                  (field === 'skill' && row.uri.endsWith('/SKILL.md'))),
            },
      )}
      loading={tree.isInitializing}
      isReady={ready || shown}
      operations={{
        toggleExpand: tree.toggleExpand,
        loadMore: (row) => tree.loadMore(row.parentId),
        retry: (row) => tree.retry(row.parentId ?? 'viking://'),
      }}
    />
  );
}

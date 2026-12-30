import { useEffect, useState } from 'react';
import { useOvClient } from '../../client/provider.js';
import type { OvRequestOptions } from '../../client/types.js';
import { ContextPicker } from '../../components/context-picker/context-picker.js';
import type { ContextPickerProps } from '../../components/context-picker/types.js';
import { displayNameFromUri } from '../../shared/directory-tree/rows.js';
import { useFsTree } from './use-fs-tree.js';
import type {
  CompileConfig,
  RenderCompileSourcePicker,
} from './preview-workflow-types.js';

interface SelectionProps extends Omit<
  ContextPickerProps,
  | 'rows'
  | 'query'
  | 'onQueryChange'
  | 'value'
  | 'multiple'
  | 'onChange'
  | 'onConfirm'
> {
  field: 'from' | 'skill';
  requestOptions?: OvRequestOptions;
  config: CompileConfig;
  compileName?: string;
  renderSourcePicker?: RenderCompileSourcePicker;
  onResetError: () => void;
  onConfirm: (
    uris: readonly string[],
    fallbackSkillUri?: string,
  ) => Promise<void>;
}

export function PreviewCompileSelection({
  config,
  compileName,
  renderSourcePicker,
  onResetError,
  onConfirm,
  ...props
}: SelectionProps) {
  const initialSelection = (
    props.field === 'from' ? config.from : [config.skill]
  ).map((uri) => ({
    uri,
    name: displayNameFromUri(uri),
    type: 'directory' as const,
  }));
  const children = (
    <PreviewCompilePicker
      {...props}
      defaultValue={initialSelection}
      multiple={props.field === 'from'}
      onChange={onResetError}
      onConfirm={(items) => onConfirm(items.map((item) => item.uri))}
    />
  );
  if (props.field === 'from' && renderSourcePicker) {
    const SourcePicker = renderSourcePicker;
    return (
      <SourcePicker
        {...{
          compileName,
          ownerUserId: config.owner_user_id ?? undefined,
          skillUri: config.skill,
          sources: config.from,
          saving: Boolean(props.confirming),
          error: props.error,
          onChange: onResetError,
          onCancel: props.onCancel ?? (() => undefined),
          onConfirm,
        }}
      >
        {children}
      </SourcePicker>
    );
  }
  return children;
}

function PreviewCompilePicker({
  field,
  requestOptions,
  ...props
}: Omit<ContextPickerProps, 'rows' | 'query' | 'onQueryChange' | 'value'> & {
  field: 'from' | 'skill';
  requestOptions?: OvRequestOptions;
}) {
  const [initialExpandedUri] = useState(() => props.defaultValue?.[0]?.uri);
  const tree = useFsTree({
    client: useOvClient(),
    rootUri: 'viking://',
    defaultExpandedPathUri: initialExpandedUri,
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
      treeLoading={!ready && !shown}
      operations={{
        toggleExpand: tree.toggleExpand,
        loadMore: (row) => tree.loadMore(row.parentId),
        retry: (row) => tree.retry(row.parentId ?? 'viking://'),
      }}
    />
  );
}

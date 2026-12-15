import { ScopeSwitcher } from './scope-layout.js';
import { Button } from '@arco-design/web-react';
import { MonitoringFlow } from '../../shared/monitoring/flow-context.js';
import type { Workflow } from '../../shared/monitoring/workflow.js';
import { scopeMonitoring } from './monitoring.js';
import { withMonitoring } from '../../shared/monitoring/with-monitoring.js';
import { useRenderErrors } from './labels.js';
import { ErrorBoundary } from '../../shared/error-boundary/error-boundary.js';

import { resolveScopeCascadeLabels } from './labels.js';
import { useI18nRevision } from '../../shared/locale-context.js';
import { ScopeSelector } from '../../components/scope-selector/scope-selector.js';
import { ScopeOptionList } from '../../components/scope-selector/scope-option-list.js';
import { useScopeCascade, useScopeCascadeLevel } from './use-scope-cascade.js';
import type { ScopeSelectorOption } from '../../components/scope-selector/types.js';
import { LibraryIcon, SpaceIcon, UserIcon } from '../../icons/index.js';
import type {
  ScopeCascadeIndex,
  ScopeCascadeLevel,
  LoadedCascadeProps,
  ScopeCascadeProps,
  ScopeCascadeSnapshot,
} from './types.js';

/**
 * 每级的默认图标，按库 / 空间 / 用户顺序。接口没有给 `icon` 时用它，使默认视图
 * 与设计稿一致；宿主给了自己的图标就照用宿主的。
 *
 * The default icon per level, in library / space / user order. It applies when an
 * adapter returns no `icon`, so the default view matches the design; a host icon
 * always wins.
 */
function defaultIcon(index: ScopeCascadeIndex, option?: ScopeSelectorOption) {
  if (index === 0) return <LibraryIcon name={option?.id ?? ''} />;
  return index === 1 ? <SpaceIcon /> : <UserIcon />;
}

/** 给没有图标的选项补上本级默认图标。Adds the level's default icon to options without one. */
function withDefaultIcons(
  options: readonly ScopeSelectorOption[],
  index: ScopeCascadeIndex,
) {
  if (options.every((option) => option.icon != null)) return options;
  return options.map((option) =>
    option.icon != null
      ? option
      : { ...option, icon: defaultIcon(index, option) },
  );
}

type LevelProps = Pick<ScopeCascadeProps, 'labels' | 'retryLabel'> & {
  index: ScopeCascadeIndex;
  level: ScopeCascadeLevel;
  name: string;
};
function ConnectedLevel(props: LevelProps) {
  const state = useScopeCascadeLevel(props.level);
  const operation = (
    props.level as ScopeCascadeLevel & {
      [scopeMonitoring]?: () => Workflow | undefined;
    }
  )[scopeMonitoring]?.();
  return (
    <MonitoringFlow operation={operation}>
      <LevelView key={state.scopeKey} {...props} state={state} />
    </MonitoringFlow>
  );
}
function LevelView({
  index,
  level,
  state,
  name,
  labels,
  retryLabel,
}: LevelProps & { state: ScopeCascadeSnapshot }) {
  const text = resolveScopeCascadeLabels();
  const options = withDefaultIcons(state.options, index);
  return (
    <ScopeSelector
      labels={labels}
      aria-label={name}
      trigger={{
        label: state.selected?.label ?? name,
        icon: state.selected?.icon ?? defaultIcon(index, state.selected),
      }}
      selectedKey={state.selected?.id ?? ''}
      options={options}
      state={{
        disabled: !state.enabled,
        loading: state.loading,
        error: state.error !== null,
      }}
      onSelectionChange={(_, option) => {
        level.select(option);
      }}
      slots={{
        errorFallback: (
          <>
            {labels?.error ?? text.error}{' '}
            <Button
              size="small"
              type="default"
              htmlType="button"
              onClick={level.refresh}
            >
              {retryLabel ?? text.retry}
            </Button>
          </>
        ),
      }}
    />
  );
}

/** Only leaf selectors subscribe to request state; this wrapper resolves language. */
function ScopeCascadeContent({
  loadLibraries,
  loadSpaces,
  loadUsers,
  onSelectionChange,
  labels,
  levelNames: names,
  retryLabel,
  ...props
}: LoadedCascadeProps) {
  useI18nRevision();
  const levelNames = names ?? resolveScopeCascadeLabels().levelNames;
  const controller = useScopeCascade(
    { loadLibraries, loadSpaces, loadUsers },
    onSelectionChange,
  );
  return (
    <ScopeSwitcher {...props}>
      <ConnectedLevel
        index={0}
        level={controller.levels[0]}
        name={levelNames[0]}
        labels={labels}
        retryLabel={retryLabel}
      />
      <ConnectedLevel
        index={1}
        level={controller.levels[1]}
        name={levelNames[1]}
        labels={labels}
        retryLabel={retryLabel}
      />
      <ConnectedLevel
        index={2}
        level={controller.levels[2]}
        name={levelNames[2]}
        labels={labels}
        retryLabel={retryLabel}
      />
    </ScopeSwitcher>
  );
}

function ScopeCascadeView<T extends ScopeSelectorOption>(
  props: ScopeCascadeProps<T>,
) {
  const { slots, ...content } = props;
  return (
    <ErrorBoundary
      fallback={slots?.errorFallback}
      message={useRenderErrors().selector}
    >
      {content.levels ? (
        <ControlledCascade {...content} />
      ) : (
        <ScopeCascadeContent {...content} />
      )}
    </ErrorBoundary>
  );
}

function ControlledCascade<T extends ScopeSelectorOption>({
  levels,
  ...root
}: Extract<ScopeCascadeProps<T>, { levels: unknown }>) {
  const first = levels[0];
  if (first.inline) {
    return <ScopeOptionList {...first} root={root} />;
  }
  return (
    <ScopeSwitcher {...root}>
      {levels.map((level, index) =>
        level.inline ? null : <ScopeSelector key={index} {...level} />,
      )}
    </ScopeSwitcher>
  );
}

/**
 * 已有数据时传 levels，提交成功后回写 selectedKey。否则依次加载库、数据空间和用户。将信号传入请求，上级变化时旧请求会被取消。
 * Keep loader references stable. Changing any loader resets all levels. Automatic selection also reports the result.
 *
 * @example
 * ```tsx
 * import { useMemo } from 'react'
 * import { ScopeCascade } from '@openviking/react/modules/scope-cascade'
 * import '@openviking/react/modules/scope-cascade/style.css'
 *
 * function Demo() {
 *   const loaders = useMemo(() => ({
 *     async loadLibraries() { return [{id:'a',label:'A'}] },
 *     async loadSpaces() { return [{id:'b',label:'B'}] },
 *     async loadUsers() { return [{id:'c',label:'C'}] },
 *   }), [])
 *   return <ScopeCascade {...loaders} onSelectionChange={value => console.log(value)} />
 * }
 * ```
 */
export const ScopeCascade = withMonitoring(ScopeCascadeView, 'ScopeCascade');

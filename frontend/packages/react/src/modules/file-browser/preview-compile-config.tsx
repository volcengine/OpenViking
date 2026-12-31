import { Tabs } from '@arco-design/web-react';
import {
  cloneElement,
  isValidElement,
  useCallback,
  useId,
  useState,
} from 'react';
import type { ReactElement } from 'react';
import { tabDomId } from '../../components/file-preview/use-file-preview-ids.js';
import type { OvClient, OvRequestOptions } from '../../client/types.js';
import { normalizeResourceUri } from '../../shared/resource-uri.js';
import { resolveDashboardUri } from './dashboard-resource.js';
import { readCompileCatalog, type CompileTarget } from './dashboard-data.js';
import { useDashboardQuery } from '../../shared/dashboard/use-dashboard-query.js';
import { PreviewQueryState } from './preview-query-state.js';
import type { FileBrowserPreviewSlots } from './preview-types.js';
import { PreviewCompileDetails } from './preview-compile-details.js';
import type {
  CanEditCompileSkill,
  PreviewWorkflowProps,
  RenderCompileSourcePicker,
} from './preview-workflow-types.js';
export type { CompileField } from './preview-compile-details.js';

export function PreviewCompileConfig(
  props: PreviewWorkflowProps & {
    canWrite: boolean;
    canEditCompileSkill?: CanEditCompileSkill;
    renderCompileSourcePicker?: RenderCompileSourcePicker;
    renderCompileConfiguration?: FileBrowserPreviewSlots['compileConfiguration'];
    onEditingChange: (_editing: boolean) => void;
    onBusyChange: (_busy: boolean) => void;
    isEditingOrSaving: boolean;
    loadingText: string;
    retryText: string;
  },
) {
  const query = useDashboardQuery(
    useCallback(
      async (client: OvClient, options: OvRequestOptions) => {
        const uri = normalizeResourceUri(
          await resolveDashboardUri(client, props.uri, options),
        );
        const catalog = await readCompileCatalog(client, uri, options);
        return catalog.named
          ? catalog.targets.filter(
              (item) =>
                normalizeResourceUri(item.to) === uri &&
                Boolean(item.compile_name),
            )
          : [{ to: uri }];
      },
      [props.uri],
    ),
    props.requestOptions,
  );
  const [selected, setSelected] = useState<string>();
  const tabsId = useId();
  const choices: CompileTarget[] = query.data ?? [];
  const choice =
    choices.find((item) => item.compile_name === selected) ?? choices[0];
  const details = choice && (
    <PreviewCompileDetails
      key={choice.compile_name ?? choice.to}
      {...props}
      compileName={choice.compile_name}
    />
  );
  const editor =
    choice?.compile_name && props.renderCompileConfiguration ? (
      <props.renderCompileConfiguration
        {...{
          children: details,
          compileName: choice.compile_name,
          skillUri: choice.skill,
          canWrite: props.canWrite,
          onEditingChange: props.onEditingChange,
          onBusyChange: props.onBusyChange,
        }}
      />
    ) : undefined;
  return (
    <>
      <PreviewQueryState
        query={query}
        text={{
          ...props.text,
          loading: props.loadingText,
          retry: props.retryText,
        }}
      />
      {choices.length > 1 ? (
        <Tabs
          type="line"
          headerPadding={false}
          className="ov-compile-config__tabs"
          activeTab={choice.compile_name}
          aria-label={props.text.configuration}
          renderTabTitle={(node, info) =>
            isValidElement(node)
              ? cloneElement(
                  node as ReactElement<{
                    id?: string;
                    tabIndex?: number;
                    onKeyDown?: (
                      event: React.KeyboardEvent<HTMLElement>,
                    ) => void;
                  }>,
                  {
                    id: tabDomId(tabsId, String(info.key)),
                    tabIndex: info.key === choice.compile_name ? 0 : -1,
                    onKeyDown: (event) => {
                      if (
                        event.key !== 'ArrowRight' &&
                        event.key !== 'ArrowLeft'
                      ) {
                        return;
                      }
                      const list = event.currentTarget.closest(
                        '[role="tablist"], .arco-tabs-header-nav',
                      );
                      const tabs = [
                        ...(list?.querySelectorAll<HTMLElement>(
                          '[role="tab"]:not([aria-disabled="true"])',
                        ) ?? []),
                      ];
                      if (tabs.length < 2) return;
                      const index = tabs.indexOf(event.currentTarget);
                      if (index < 0) return;
                      event.preventDefault();
                      const step = event.key === 'ArrowRight' ? 1 : -1;
                      tabs[(index + step + tabs.length) % tabs.length]?.focus();
                    },
                  },
                )
              : node
          }
          onChange={setSelected}
        >
          {choices.map((item) => (
            <Tabs.TabPane
              key={item.compile_name}
              title={item.compile_name}
              disabled={props.isEditingOrSaving && item !== choice}
            />
          ))}
        </Tabs>
      ) : null}
      {query.data && !choices.length ? (
        <p role="status">{props.text.configurationEmpty}</p>
      ) : null}
      {choice ? (
        <div
          role={choices.length > 1 ? 'tabpanel' : undefined}
          aria-labelledby={
            choices.length > 1
              ? tabDomId(tabsId, choice.compile_name!)
              : undefined
          }
        >
          {editor ?? details}
        </div>
      ) : null}
    </>
  );
}

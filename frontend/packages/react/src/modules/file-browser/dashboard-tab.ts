import { createElement } from 'react';
import type { OvRequestOptions } from '../../client/types.js';
import type { FilePreviewTab } from '../../components/file-preview/index.js';
import { ExperienceBoardIcon, WikiBoardIcon } from '../../icons/index.js';
import { dashboardLabels } from './dashboard-labels.js';
import { dashboardKey, type FileBrowserDashboard } from './dashboard-model.js';
import { EmbeddedExperienceDashboard } from '../experience-dashboard/experience-dashboard.js';
import type { ExperienceDataSource } from '../experience-dashboard/experience-data-source.js';
import type { FileBrowserDashboardLabels } from './types.js';
import { WikiDashboardView, createWikiView } from './wiki-dashboard-pane.js';
import type { useWikiDashboard } from './use-wiki-dashboard.js';

export function createDashboardTab(
  dashboard: FileBrowserDashboard,
  {
    labels,
    requestOptions,
    generation,
    isFile,
    wikiQuery,
    experienceDataSource,
    renderDashboard,
    onOpenUri,
    onOpenDashboard,
  }: {
    labels?: FileBrowserDashboardLabels;
    requestOptions?: OvRequestOptions;
    generation: number;
    isFile: boolean;
    wikiQuery: ReturnType<typeof useWikiDashboard>;
    experienceDataSource?: ExperienceDataSource;
    renderDashboard?: NonNullable<
      import('./types.js').FileBrowserProps['slots']
    >['dashboard'];
    onOpenUri: (uri: string) => void;
    onOpenDashboard: (uri: string) => void;
  },
): FilePreviewTab {
  const { uri } = dashboard;
  const text = dashboardLabels(labels);
  const experience = dashboard.kind === 'experience';
  const result = wikiQuery.data;
  const count =
    result?.kind === 'file'
      ? result.data.conflicts.filter((conflict) => conflict.state === 'unfixed')
          .length
      : result?.data.conflictFileCount;
  const common = { uri, onOpenUri };
  const content = experience
    ? createElement(EmbeddedExperienceDashboard, {
        ...common,
        requestOptions,
        dataSource: experienceDataSource,
        refreshGeneration: generation,
      })
    : createElement(WikiDashboardView, {
        ...common,
        kind: isFile ? 'file' : 'directory',
        query: wikiQuery,
        onOpenDashboard,
      });
  return {
    key: dashboardKey(uri),
    title: experience ? text.experienceTitle : text.wikiTitle,
    badge:
      !experience && count !== undefined && count > 0
        ? {
            count,
            label:
              result?.kind === 'file'
                ? text.wikiConflictCount(count)
                : text.wikiConflictFileCount(count),
          }
        : undefined,
    icon: createElement(experience ? ExperienceBoardIcon : WikiBoardIcon, {
      width: 14,
      height: 14,
    }),
    kind: 'content',
    hideWhileEditing: true,
    content: renderDashboard
      ? createElement(renderDashboard, {
          dashboard,
          children: content,
          createWikiView: experience
            ? undefined
            : (input) => createWikiView(uri, input),
        })
      : content,
  };
}

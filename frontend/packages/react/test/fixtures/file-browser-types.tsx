import {
  FileBrowser,
  ContextPicker,
  ExperienceDashboard,
} from '@openviking/react';
import { FilePreview } from '@openviking/react/components/file-preview';
const rows = [] as const;
<FileBrowser defaultUri="viking://resources" />;
<FileBrowser uri={null} onNavigate={() => {}} />;
<FileBrowser defaultExpansion={{ expandedUris: [], collapsedUris: [] }} />;
// @ts-expect-error do not combine default and controlled selection
<FileBrowser
  uri={null}
  defaultUri="viking://resources"
  onNavigate={() => {}}
/>;
<FileBrowser
  defaultExpansion="viking://resources"
  readOnly={(target) => target.kind === 'compileSkill'}
/>;
<FileBrowser acl={{ enabled: false, deniedEntries: 'hide' }} />;
// @ts-expect-error a snapshot must preserve explicit folds
<FileBrowser defaultExpansion={{ expandedUris: [] }} />;
// @ts-expect-error use either the built-in drawer or the host trigger
<FileBrowser
  agentConnect={{ apiKey: '' }}
  slots={{ connectAgent: () => null }}
/>;
// @ts-expect-error navigation is a single intent
<FileBrowser onRowSelect={() => {}} />;
// @ts-expect-error use slots
<FileBrowser previewSlots={{}} />;
// @ts-expect-error tree persistence now includes explicit folds
<FileBrowser defaultExpandedUris={[]} />;
// @ts-expect-error a single leave decision covers resource and tab changes
<FileBrowser requestPreviewTabChange={() => {}} />;
// @ts-expect-error a search writer alone cannot display the typed query
<ContextPicker open rows={rows} onCancel={() => {}} onQueryChange={() => {}} />;
// @ts-expect-error query must be writable
<ContextPicker open rows={rows} onCancel={() => {}} query="" />;
// @ts-expect-error controlled selection must be writable
<ContextPicker open rows={rows} onCancel={() => {}} value={[]} />;
<ContextPicker
  open
  rows={rows}
  onCancel={() => {}}
  value={[]}
  onChange={() => {}}
  query=""
  onQueryChange={() => {}}
/>;
<ExperienceDashboard
  kind="directory"
  uri="viking://resources"
  data={{ items: [] }}
  // @ts-expect-error trajectory controls are not available in the directory
  onLoadMore={() => {}}
/>;

// @ts-expect-error An open modal needs a dismissal path
<ContextPicker open rows={rows} />;
// @ts-expect-error Use confirming only while submitting
<ContextPicker open rows={rows} onCancel={() => {}} disabled />;

const previewTabs = [
  {
    kind: 'file',
    key: 'demo',
    source: { content: 'text', fileName: 'demo.md' },
  },
] as const;
<FilePreview tabs={previewTabs} defaultActiveKey="demo" />;
<FilePreview tabs={previewTabs} activeKey="demo" onActiveChange={() => {}} />;
// @ts-expect-error Controlled preview needs a writer
<FilePreview tabs={previewTabs} activeKey="demo" />;
// @ts-expect-error Initial and controlled tabs cannot be combined
<FilePreview
  tabs={previewTabs}
  activeKey="demo"
  defaultActiveKey="demo"
  onActiveChange={() => {}}
/>;

<FileBrowser
  acl={{
    enabled: false,
    deniedEntries: 'hide',
    // @ts-expect-error display-only filtering cannot supply active grant resolvers
    resolvePermission: async () => 'manage',
  }}
/>;
<FileBrowser acl={{ enabled: true, deniedEntries: 'hide' }} />;

<FileBrowser
  slots={{ dashboard: null }}
  uri={null}
  onNavigate={(event) => {
    if (event.kind === 'missing') event.uri.toUpperCase();
  }}
/>;
// @ts-expect-error request settings belong to the Provider
<FileBrowser requestOptions={{}} />;
// @ts-expect-error disable discovery with slots.dashboard
<FileBrowser dashboardKinds={[]} />;
// @ts-expect-error use a dashboard slot or standalone ExperienceDashboard
<FileBrowser experienceDashboardSlots={{}} />;
// @ts-expect-error missing resources use a navigation intent
<FileBrowser onPreviewError={() => {}} />;

// @vitest-environment jsdom
import { FilePreview } from '@openviking/react/components/file-preview'
import { getI18n as getSharedUiI18n } from '@openviking/react/i18n'
import type {
  FileBrowserHandle,
  FileBrowserProps,
} from '@openviking/react/modules/file-browser'

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useEffect, useImperativeHandle } from 'react'
import type { ComponentType, PropsWithChildren, Ref } from 'react'
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest'

import type * as WorkbenchConsoleModule from '#/features/workbench/filesystem/components/workbench-console'
import { Route } from '#/routes/filesystem/route'
import type * as OvClientModule from '#/shared/api/ov-client'

const mocks = vi.hoisted(() => ({
  provider: 'opensource',
  preview: vi.fn(),
  getEditor: vi.fn(),
  saveDocument: vi.fn(),
  agent: vi.fn(),
  console: vi.fn(),
  fetchFsStat: vi.fn(),
  getContentDownload: vi.fn(),
  saveFileContent: vi.fn(),
  reveal: vi.fn(),
  mountBrowser: vi.fn(),
  invalidateList: vi.fn(),
  invalidateAll: vi.fn(),
  navigate: vi.fn(),
  dataManagement: vi.fn(),
  addResource: vi.fn(),
  search: {},
}))

vi.mock('@tanstack/react-router', async (importOriginal) => {
  const actual = await importOriginal()
  return Object.assign({}, actual, {
    getRouteApi: () => ({ useSearch: () => mocks.search }),
    createFileRoute: () => (options: Record<string, unknown>) => ({
      ...options,
      fullPath: '/filesystem',
      options,
      useSearch: () => mocks.search,
    }),
    useNavigate: () => mocks.navigate,
    useBlocker: () => undefined,
  })
})

vi.mock('#/shared/components/studio-header-actions', () => ({
  StudioHeaderActions: ({ children }: PropsWithChildren) => children,
}))

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

vi.mock('#/features/connection/hooks/use-studio-service', () => ({
  useStudioService: () => ({ provider: mocks.provider, ready: true }),
}))
vi.mock('#/features/connection/hooks/use-app-connection', () => ({
  useAppConnection: () => ({ identityScopeKey: 'test' }),
}))

vi.mock('#/features/workbench/resources/hooks/viking-fm', () => ({
  useInvalidateVikingFs: () => ({
    invalidateList: mocks.invalidateList,
    invalidateAll: mocks.invalidateAll,
  }),
  useVikingFsList: () => ({ data: { entries: [] }, isFetching: false }),
}))

vi.mock('#/features/workbench/resources/lib/api', () => ({
  fetchFsStat: mocks.fetchFsStat,
  saveFileContent: mocks.saveFileContent,
}))

vi.mock('#/shared/api/ov-client', async (importOriginal) => ({
  ...(await importOriginal<typeof OvClientModule>()),
  getContentDownload: mocks.getContentDownload,
}))

vi.mock('#/shared/components/code-editor', () => ({
  CodeEditor: ({
    initialContent,
    ariaLabel,
    onChange,
  }: {
    initialContent: string
    ariaLabel: string
    onChange: (content: string) => void
  }) => (
    <textarea
      aria-label={ariaLabel}
      value={initialContent}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}))

vi.mock('#/features/workbench/resources/components/add-resource-page', () => ({
  AddResourceForm: (props: { initialTargetUri?: string }) => {
    mocks.addResource(props)
    return null
  },
}))

vi.mock('#/features/workbench/resources/hooks/use-resource-upload', () => ({
  useResourceUpload: () => ({
    activeTaskCount: 0,
    hasActiveTasks: false,
    isRefreshingTasks: false,
    refreshTasks: vi.fn(),
    tasks: [],
  }),
}))

vi.mock(
  '#/features/workbench/filesystem/components/workbench-file-browser',
  () => ({
    WorkbenchFileBrowser: (
      props: FileBrowserProps & { ref?: Ref<FileBrowserHandle> },
    ) => {
      useImperativeHandle(props.ref, () => ({
        openResource: mocks.reveal,
        getEditor: mocks.getEditor,
      }))
      useEffect(() => {
        mocks.mountBrowser()
      }, [])
      mocks.preview(props)
      return (
        <>
          <div data-testid="preview" onKeyDownCapture={props.onKeyDownCapture}>
            {props.uri}
          </div>
          {props.slots?.importResources && (
            <props.slots.importResources
              disabled={Boolean(props.readOnly)}
              trigger={
                <button type="button" disabled={props.readOnly === true}>
                  Fixture import
                </button>
              }
            />
          )}
          <FilePreview
            labels={{ edit: 'Edit document', save: 'Save document' }}
            onEditingStateChange={props.editing?.onStateChange}
            tabs={[
              {
                kind: 'file',
                key: props.uri ?? 'empty',
                source: {
                  path: props.uri ?? undefined,
                  fileName: 'preview.md',
                  content: '',
                },
                editing: props.readOnly
                  ? undefined
                  : { save: mocks.saveDocument },
                slots: {
                  footer: props.slots?.footerMeta ? (
                    <props.slots.footerMeta uri={props.uri ?? ''} kind="file" />
                  ) : undefined,
                },
                actions: (context) => {
                  const actionItems = props.previewActions?.items
                  return typeof actionItems === 'function'
                    ? actionItems({
                        ...context,
                        canDelete: false,
                        deleteFile: vi.fn(),
                        defaultActions: [
                          {
                            key: 'download',
                            label: 'Download',
                            icon: null,
                            onClick: vi.fn(),
                          },
                        ],
                      })
                    : (actionItems ?? [])
                },
              },
            ]}
          />
        </>
      )
    },
  }),
)

vi.mock(
  '#/features/workbench/filesystem/components/filesystem-resize-handle',
  () => ({
    FilesystemResizeHandle: () => null,
  }),
)

vi.mock('#/features/workbench/filesystem/components/agent-panel', () => ({
  AgentPanel: mocks.agent,
}))
vi.mock('#/features/workbench/filesystem/components/workbench-console', () => ({
  WorkbenchConsole: mocks.console,
}))
vi.mock(
  '#/features/workbench/filesystem/components/data-management-dialog',
  () => ({
    DataManagementDialog: (props: { uri: string; isDirectory: boolean }) => {
      mocks.dataManagement(props)
      return <div data-testid="data-management-uri">{props.uri}</div>
    },
  }),
)
vi.mock(
  '#/features/workbench/filesystem/components/delete-document-dialog',
  () => ({
    DeleteDocumentDialog: ({
      uri,
      onClose,
      onDeleted,
    }: {
      uri: string
      onClose: () => void
      onDeleted: (uri: string) => void
    }) => (
      <div role="alertdialog">
        <span>{uri}</span>
        <button onClick={onClose}>cancel-delete</button>
        <button onClick={() => onDeleted(uri)}>confirm-delete</button>
      </div>
    ),
  }),
)
vi.mock('#/features/workbench/resources/components/find-palette', () => ({
  FindPalette: ({ open, scopeUri }: { open: boolean; scopeUri: string }) =>
    open ? <div role="dialog">{scopeUri}</div> : null,
}))

const FilesystemRoute = Route.options.component as ComponentType & {
  preload?: () => Promise<void>
}
const firstFile = 'viking://user/default/memories/first.md'
const secondFile = 'viking://user/default/memories/second.md'
const parentDirectory = 'viking://user/default/memories/'

function renderFilesystem() {
  const client = new QueryClient()
  return render(<FilesystemRoute />, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  })
}

async function openPreviewActions() {
  const trigger = screen.getByRole('button', { name: 'More actions' })
  await userEvent.click(trigger)
  const menu = await screen.findByRole('menu')
  await waitFor(() =>
    expect(window.getComputedStyle(menu).pointerEvents).not.toBe('none'),
  )
}

describe('filesystem workbench', () => {
  beforeAll(async () => {
    await getSharedUiI18n().changeLanguage('en')
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        disconnect() {}
      },
    )
    await FilesystemRoute.preload?.()
  })

  afterAll(() => vi.unstubAllGlobals())
  afterEach(cleanup)

  beforeEach(() => {
    mocks.provider = 'opensource'
    mocks.preview.mockClear()
    mocks.getEditor.mockReset()
    mocks.saveDocument.mockReset().mockResolvedValue(undefined)
    mocks.agent.mockReset().mockReturnValue(null)
    mocks.console.mockReset().mockReturnValue(null)
    mocks.search = { file: firstFile, uri: parentDirectory }
    mocks.fetchFsStat.mockReset().mockImplementation(async (uri: string) => ({
      isDir: uri.endsWith('/'),
    }))
    mocks.getContentDownload.mockReset()
    mocks.saveFileContent.mockReset().mockResolvedValue(undefined)
    mocks.reveal.mockReset().mockResolvedValue(true)
    mocks.mountBrowser.mockClear()
    mocks.invalidateList.mockReset().mockResolvedValue(undefined)
    mocks.invalidateAll.mockReset().mockResolvedValue(undefined)
    mocks.navigate.mockReset()
    mocks.dataManagement.mockReset()
    mocks.addResource.mockReset()
  })

  it.each([{ metaKey: true }, { ctrlKey: true }])(
    'saves only the current idle editor on the save shortcut (%j)',
    async (modifier) => {
      renderFilesystem()
      const preview = await screen.findByTestId('preview')
      const save = vi.fn()
      const press = () => fireEvent.keyDown(preview, { key: 's', ...modifier })
      expect(press()).toBe(true)
      mocks.getEditor.mockReturnValue({ editing: true, busy: true, save })
      expect(press()).toBe(false)
      expect(save).not.toHaveBeenCalled()
      mocks.getEditor.mockReturnValue({ editing: true, busy: false, save })
      expect(press()).toBe(false)
      expect(save).toHaveBeenCalledTimes(1)
    },
  )

  it.each([{ metaKey: true }, { ctrlKey: true }])(
    'reserves K for FileBrowser and opens the current-directory palette with F (%j)',
    (modifier) => {
      renderFilesystem()

      expect(fireEvent.keyDown(document.body, { key: 'k', ...modifier })).toBe(
        true,
      )
      expect(screen.queryByRole('dialog')).toBeNull()

      expect(fireEvent.keyDown(document.body, { key: 'f', ...modifier })).toBe(
        false,
      )
      expect(screen.getByRole('dialog').textContent).toBe(parentDirectory)
    },
  )

  it('leaves the find shortcut to CodeMirror when its editor has focus', () => {
    renderFilesystem()
    render(
      <div className="cm-editor">
        <textarea />
      </div>,
    )
    const editor = screen.getByRole('textbox')
    editor.focus()

    expect(fireEvent.keyDown(editor, { key: 'f', metaKey: true })).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('uses only native tabs for a direct user experience file', () => {
    const uri = 'viking://user/alice/memories/experiences/release-check.md'
    mocks.search = { file: uri }
    renderFilesystem()

    const props: FileBrowserProps = mocks.preview.mock.lastCall![0]
    expect(props.uri).toBe(uri)
    expect(screen.queryByRole('button', { name: 'Edit document' })).toBeNull()
    expect(screen.queryByText('ide.experienceDetails')).toBeNull()
  })

  it('edits and saves the current file in its own preview pane', async () => {
    renderFilesystem()
    const edit = await screen.findByRole('button', { name: 'Edit document' })
    const pane = edit.closest('[role="tabpanel"]')
    await userEvent.click(edit)

    const save = await screen.findByRole('button', { name: 'Save document' })
    expect(save.closest('[role="tabpanel"]')).toBe(pane)
    expect(screen.queryByRole('dialog')).toBeNull()
    await userEvent.click(save)

    expect(mocks.saveDocument).toHaveBeenCalledExactlyOnceWith('')
    expect(
      await screen.findByRole('button', { name: 'Edit document' }),
    ).toBeTruthy()
  })

  it('edits an extensionless text file in the existing pane and saves the full draft', async () => {
    const uri = 'viking://user/default/memories/README'
    mocks.search = { file: uri }
    mocks.getContentDownload.mockResolvedValue({
      data: {
        size: 4,
        arrayBuffer: async () => new TextEncoder().encode('old\n').buffer,
      },
    })
    renderFilesystem()
    const edit = await screen.findByRole('button', { name: 'filePreview.edit' })
    const pane = edit.closest('[role="tabpanel"]')
    await userEvent.click(edit)

    const editor = await screen.findByRole('textbox', { name: 'README' })
    expect(editor.closest('[role="tabpanel"]')).toBe(pane)
    expect(screen.queryByRole('dialog')).toBeNull()
    fireEvent.change(editor, { target: { value: 'new\n' } })
    await userEvent.click(
      screen.getByRole('button', { name: 'filePreview.save' }),
    )
    await waitFor(() =>
      expect(mocks.saveFileContent).toHaveBeenCalledExactlyOnceWith(
        uri,
        'new\n',
        expect.any(AbortSignal),
      ),
    )
    expect(
      await screen.findByRole('button', { name: 'filePreview.edit' }),
    ).toBeTruthy()
  })

  it('keeps the original file and draft if the server changed during editing', async () => {
    const uri = 'viking://user/default/memories/script.py'
    mocks.search = { file: uri }
    for (const contents of ['original', 'changed']) {
      mocks.getContentDownload.mockResolvedValueOnce({
        data: {
          size: contents.length,
          arrayBuffer: async () => new TextEncoder().encode(contents).buffer,
        },
      })
    }
    renderFilesystem()
    await userEvent.click(
      await screen.findByRole('button', { name: 'filePreview.edit' }),
    )
    const editor = await screen.findByRole('textbox', { name: 'script.py' })
    fireEvent.change(editor, { target: { value: 'draft' } })
    await userEvent.click(
      screen.getByRole('button', { name: 'filePreview.save' }),
    )
    expect((await screen.findByRole('alert')).textContent).toBe(
      'filesystem:ide.fileChangedDuringEdit',
    )
    expect((editor as HTMLTextAreaElement).value).toBe('draft')
    expect(mocks.saveFileContent).not.toHaveBeenCalled()
  })

  it('removes write controls for an explicitly read-only text file', async () => {
    const uri = 'viking://resources/readonly/script.py'
    mocks.search = { file: uri }
    mocks.fetchFsStat.mockImplementation(async (target: string) => ({
      isDir: target.endsWith('/'),
      access: 'read',
    }))
    renderFilesystem()
    await waitFor(() =>
      expect(mocks.fetchFsStat).toHaveBeenCalledWith(uri, {
        throwOnError: true,
      }),
    )
    expect(
      screen.queryByRole('button', { name: 'filePreview.edit' }),
    ).toBeNull()
    expect(screen.queryByRole('button', { name: 'Edit document' })).toBeNull()
    expect(mocks.getContentDownload).not.toHaveBeenCalled()
  })

  it('keeps global management available from a read-only preview', async () => {
    mocks.search = { file: 'viking://resources/readonly/view.pdf' }
    mocks.fetchFsStat.mockImplementation(async (uri: string) => ({
      isDir: uri.endsWith('/'),
      access: 'read',
    }))
    renderFilesystem()
    await waitFor(() =>
      expect(mocks.preview).toHaveBeenCalledWith(
        expect.objectContaining({ readOnly: true }),
      ),
    )
    await userEvent.click(
      screen.getByRole('button', { name: 'Fixture import' }),
    )
    expect(
      screen.queryByRole('menuitem', { name: 'importMenu.manageSync' }),
    ).toBeNull()
    await userEvent.click(
      await screen.findByRole('menuitem', {
        name: 'importMenu.manageCompileSchedules',
      }),
    )
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/compile',
      search: { tab: 'schedules' },
    })
  })

  it('places sync task management below remote file in the sync submenu with a distinct icon', async () => {
    renderFilesystem()
    await userEvent.click(
      screen.getByRole('button', { name: 'Fixture import' }),
    )
    const syncTrigger = await screen.findByRole('menuitem', {
      name: 'importMenu.sync',
    })
    await userEvent.hover(syncTrigger)
    const manageSyncItem = await screen.findByRole('menuitem', {
      name: 'importMenu.manageSync',
    })
    const remoteFileItem = screen.getByRole('menuitem', {
      name: 'addResource:sourcePicker.remoteFile',
    })
    expect(
      Boolean(
        remoteFileItem.compareDocumentPosition(manageSyncItem) &
        Node.DOCUMENT_POSITION_FOLLOWING,
      ),
    ).toBe(true)
    expect(manageSyncItem.querySelector('.lucide-list-checks')).toBeTruthy()
    expect(manageSyncItem.querySelector('.lucide-refresh-cw')).toBeNull()
    await userEvent.click(manageSyncItem)
    expect(mocks.navigate).toHaveBeenCalledWith({ to: '/watches' })
  })

  it('keeps the current resource when FileBrowser blocks a navigation during editing', async () => {
    mocks.agent.mockImplementation(({ children }) => children(undefined))
    mocks.fetchFsStat.mockResolvedValue({ isDir: false, name: 'other.md' })
    mocks.reveal.mockResolvedValue(false)
    renderFilesystem()

    const props: FileBrowserProps = mocks.preview.mock.lastCall![0]
    const { onOpenResource } = mocks.console.mock.lastCall![0]
    await act(async () => {
      props.editing?.onStateChange?.(true, true)
      await onOpenResource(secondFile)
    })

    expect(mocks.reveal).toHaveBeenCalledExactlyOnceWith(secondFile)
    expect(mocks.navigate).not.toHaveBeenCalled()
    expect(screen.getByTestId('preview').textContent).toBe(firstFile)
  })

  it('offers file deletion and clears the deleted preview and URL', async () => {
    renderFilesystem()
    await openPreviewActions()
    expect(screen.getByRole('menuitem', { name: 'Download' })).toBeTruthy()
    expect(
      screen.queryByRole('menuitem', { name: 'resources:filePreview.edit' }),
    ).toBeNull()
    await userEvent.click(
      screen.getByRole('menuitem', { name: 'dataManagement:deleteDocument' }),
    )
    expect(screen.getByRole('alertdialog').textContent).toContain(firstFile)
    expect(screen.getByTestId('preview')).toBeTruthy()
    await userEvent.click(
      screen.getByRole('button', { name: 'confirm-delete' }),
    )
    await waitFor(() =>
      expect(screen.getByTestId('preview').textContent).toBe(
        parentDirectory.slice(0, -1),
      ),
    )
    expect(mocks.invalidateAll).toHaveBeenCalled()
    const navigation = mocks.navigate.mock.lastCall![0]
    expect(
      navigation.search({ file: firstFile, uri: parentDirectory }),
    ).toEqual({ uri: parentDirectory })
  })
  it('preserves a newer selection after deletion of the confirmed file', async () => {
    const { rerender } = renderFilesystem()
    await openPreviewActions()
    await userEvent.click(
      screen.getByRole('menuitem', { name: 'dataManagement:deleteDocument' }),
    )
    mocks.search = { file: secondFile, uri: parentDirectory }
    rerender(<FilesystemRoute />)
    await waitFor(() =>
      expect(screen.getByTestId('preview').textContent).toBe(secondFile),
    )
    await userEvent.click(
      screen.getByRole('button', { name: 'confirm-delete' }),
    )
    expect(screen.getByTestId('preview').textContent).toBe(secondFile)
  })

  it('opens the standalone task list from the workbench header', async () => {
    renderFilesystem()

    await userEvent.click(screen.getByRole('button', { name: 'title' }))

    expect(mocks.navigate).toHaveBeenCalledWith({
      to: '/tasks',
      search: { file: firstFile, uri: parentDirectory },
    })
  })

  it('offers OVPack for the parent resource directory while a file is selected', async () => {
    mocks.search = {
      file: 'viking://resources/preferences/response-tone.md',
      uri: 'viking://resources/preferences/',
    }
    renderFilesystem()

    await openPreviewActions()
    await userEvent.click(
      screen.getByRole('menuitem', { name: 'dataManagement:exportMenu' }),
    )
    expect(screen.getByTestId('data-management-uri').textContent).toBe(
      'viking://resources/preferences/',
    )
    expect(mocks.dataManagement.mock.lastCall?.[0].isDirectory).toBe(true)
    expect(mocks.dataManagement.mock.lastCall?.[0].initialTransferTab).toBe(
      'export',
    )
  })

  it('offers OVPack on hosted resource directories too', async () => {
    mocks.provider = 'volcengine'
    mocks.search = {
      file: 'viking://resources/preferences/response-tone.md',
      uri: 'viking://resources/preferences/',
    }
    renderFilesystem()

    await openPreviewActions()
    await userEvent.click(
      screen.getByRole('menuitem', { name: 'dataManagement:importMenu' }),
    )
    expect(screen.getByTestId('data-management-uri').textContent).toBe(
      'viking://resources/preferences/',
    )
    expect(mocks.dataManagement.mock.lastCall?.[0].isDirectory).toBe(true)
    expect(mocks.dataManagement.mock.lastCall?.[0].initialTransferTab).toBe(
      'import',
    )
  })

  it('keeps history, export and compile available on a read-only directory', async () => {
    const uri = 'viking://resources/im/feishu/'
    mocks.search = { uri }
    mocks.fetchFsStat.mockResolvedValue({ isDir: true, access: 'read' })
    renderFilesystem()

    await openPreviewActions()
    expect(mocks.fetchFsStat).toHaveBeenCalledWith(uri, { throwOnError: true })
    expect(mocks.preview.mock.lastCall?.[0].readOnly).toBe(true)
    expect(
      screen.getByRole('menuitem', { name: 'dataManagement:historyMenu' }),
    ).toBeTruthy()
    expect(
      screen.getByRole('menuitem', { name: 'compile:compileThisFolder' }),
    ).toBeTruthy()
    expect(
      screen.queryByRole('menuitem', { name: 'dataManagement:importMenu' }),
    ).toBeNull()
    expect(
      screen.queryByRole('menuitem', { name: 'explorer.addResource' }),
    ).toBeNull()

    await userEvent.click(
      screen.getByRole('menuitem', { name: 'dataManagement:exportMenu' }),
    )
    expect(mocks.dataManagement.mock.lastCall?.[0]).toMatchObject({
      uri,
      allowImport: false,
    })
  })

  it('uses the writable directory as the default resource import target', async () => {
    const uri = 'viking://resources/im/feishu/'
    mocks.search = { uri }
    mocks.fetchFsStat.mockResolvedValue({ isDir: true, access: 'write' })
    renderFilesystem()

    await openPreviewActions()
    expect(mocks.preview.mock.lastCall?.[0].readOnly).toBe(false)
    expect(
      screen.getByRole('menuitem', { name: 'dataManagement:importMenu' }),
    ).toBeTruthy()
    await userEvent.click(
      screen.getByRole('menuitem', { name: 'explorer.addResource' }),
    )
    expect(mocks.addResource.mock.lastCall?.[0]).toMatchObject({
      initialTargetUri: uri,
    })
  })

  it('opens the existing local upload form from a terminal command', async () => {
    const { WorkbenchConsole } = await vi.importActual<
      typeof WorkbenchConsoleModule
    >('#/features/workbench/filesystem/components/workbench-console')
    mocks.search = { panel: 'terminal', uri: parentDirectory }
    mocks.agent.mockImplementation(({ children }) => children({}))
    mocks.console.mockImplementation(WorkbenchConsole)
    renderFilesystem()

    const input = await screen.findByRole('textbox')
    expect(input.getAttribute('name')).toBe('command')
    fireEvent.change(input, {
      target: { value: 'ov add-resource "./notes/a file.md"' },
    })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() =>
      expect(mocks.addResource.mock.lastCall?.[0]).toMatchObject({
        initialMode: 'upload',
      }),
    )
    const dialog = screen.getByRole('dialog')
    expect(dialog.classList.contains('flex')).toBe(true)
    expect(dialog.classList.contains('flex-col')).toBe(true)
    expect(dialog.classList.contains('overflow-hidden')).toBe(true)
    const scrollContainer = dialog.querySelector('.overflow-y-auto')
    expect(scrollContainer?.classList.contains('min-h-0')).toBe(true)
    expect(scrollContainer?.classList.contains('flex-1')).toBe(true)
  })

  it('checks the parent directory for OVPack import when a file is selected', async () => {
    const uri = 'viking://resources/im/feishu/'
    mocks.search = { file: `${uri}notes.md`, uri }
    mocks.fetchFsStat.mockRejectedValue({ statusCode: 403 })
    renderFilesystem()

    await openPreviewActions()
    expect(mocks.fetchFsStat).toHaveBeenCalledWith(uri, {
      throwOnError: true,
    })
    expect(
      screen.queryByRole('menuitem', { name: 'dataManagement:importMenu' }),
    ).toBeNull()
    expect(
      screen.getByRole('menuitem', { name: 'dataManagement:exportMenu' }),
    ).toBeTruthy()
  })

  it('shows only the CLI tab for hosted reads while keeping local tools unavailable', async () => {
    mocks.provider = 'volcengine'
    mocks.search = { file: firstFile, panel: 'agent', uri: parentDirectory }
    renderFilesystem()
    await openPreviewActions()
    await userEvent.click(
      screen.getByRole('menuitem', { name: 'dataManagement:historyMenu' }),
    )
    expect(screen.getByTestId('data-management-uri').textContent).toBe(
      firstFile,
    )
    expect(
      screen.queryByRole('menuitem', { name: 'dataManagement:exportMenu' }),
    ).toBeNull()
    expect(screen.getByTestId('preview').textContent).toBe(firstFile)
    const resolvedActions =
      mocks.preview.mock.lastCall?.[0].previewActions.items({
        defaultActions: [
          { key: 'download', label: 'Download', icon: null, onClick: vi.fn() },
          { key: 'delete', label: 'Delete', icon: null, onClick: vi.fn() },
        ],
      })
    const actionKeys = resolvedActions.flatMap(
      (entry: { key: string } | Array<{ key: string }>) =>
        Array.isArray(entry) ? entry.map((item) => item.key) : [entry.key],
    )
    expect(actionKeys).toContain('download')
    expect(actionKeys).not.toContain('delete')
    expect(mocks.agent).not.toHaveBeenCalled()
    expect(mocks.console).toHaveBeenCalled()
    expect(mocks.console.mock.lastCall?.[0].mode).toBeUndefined()
    expect(mocks.console.mock.lastCall?.[0].onModeChange).toBeUndefined()
    expect(mocks.console.mock.lastCall?.[0].conversation).toBeUndefined()
    expect(screen.queryByText('addResource.title')).toBeNull()
  })

  it.each([
    ['.abstract.md', '.abstract.md'],
    ['.overview.md', '.overview.md'],
    ['_abstract.md', '.abstract.md'],
    ['_overview.md', '.overview.md'],
  ])(
    'reveals the summary directory in the existing tree for %s',
    async (name, summaryFile) => {
      mocks.provider = 'volcengine'
      mocks.fetchFsStat.mockResolvedValue({ isDir: true, name: 'deep' })
      const directory = 'viking://resources/deep/'
      renderFilesystem()
      const { onOpenResource } = mocks.console.mock.lastCall![0]
      mocks.fetchFsStat.mockClear()

      await act(async () => onOpenResource(directory + name))

      expect(mocks.fetchFsStat).toHaveBeenCalledExactlyOnceWith(directory, {
        throwOnError: true,
      })
      expect(mocks.reveal).toHaveBeenCalledExactlyOnceWith(
        directory + summaryFile,
      )
      expect(mocks.mountBrowser).toHaveBeenCalledTimes(1)
      expect(mocks.preview.mock.lastCall?.[0]).toMatchObject({
        uri: directory.slice(0, -1),
      })
    },
  )
})

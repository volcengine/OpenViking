import type { FilePreviewAction } from '@openviking/react/components/file-preview'
import type {
  FileBrowserFooterMetaSlotProps,
  FileBrowserHandle,
  FileBrowserImportResourcesSlotProps,
} from '@openviking/react/modules/file-browser'
import { StudioHeaderActions } from '#/shared/components/studio-header-actions'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import styles from './workbench.module.css'
import { WorkbenchDirectory } from './components/workbench-directory'
import {
  needsExperienceDetailTab,
  isSystemUri,
  usesWorkbenchDirectoryView,
} from './lib/document-kind'
import { useDocumentGuard } from './lib/use-document-guard'
import { showErrorToast } from '#/shared/lib/error-toast'
import { getRouteApi, useNavigate, useBlocker } from '@tanstack/react-router'
import {
  GalleryVerticalEndIcon,
  BarChart3Icon,
  PencilIcon,
  ArrowLeftIcon,
  CopyIcon,
  HistoryIcon,
  Trash2Icon,
  DownloadIcon,
  PanelRightCloseIcon,
  PanelRightOpenIcon,
  UploadIcon,
  WandSparkles,
} from 'lucide-react'
import type {
  CSSProperties,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react'
import {
  createContext,
  useContext,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'

import { useAppConnection } from '#/features/connection/hooks/use-app-connection'
import { useStudioService } from '#/features/connection/hooks/use-studio-service'
import { CompileForm } from '#/features/workbench/compile/components/compile-form'
import { AddResourceForm } from '#/features/workbench/resources/components/add-resource-page'
import { FindPalette } from '#/features/workbench/resources/components/find-palette'
import { ImportSkillDialog } from '#/features/workbench/skills/components/import-skill-dialog'
import { ResourceImportMenu } from './components/resource-import-menu'
import type { ResourceImportEntry } from './components/resource-import-menu'
import { WorkbenchTextEditor } from './components/workbench-text-editor'
import type { WorkbenchTextEditorHandle } from './components/workbench-text-editor'
import { WorkbenchFileBrowser } from './components/workbench-file-browser'
import { SharedFilePreview } from './components/shared-file-preview'
import { useResourceUpload } from '#/features/workbench/resources/hooks/use-resource-upload'
import { useInvalidateVikingFs } from '#/features/workbench/resources/hooks/viking-fm'
import { fetchFsStat } from '#/features/workbench/resources/lib/api'
import {
  detectFileType,
  fileNameFromUri,
  normalizeDirUri,
  normalizeFileUri,
  parentUri,
} from '#/shared/lib/viking-fs'
import type { VikingFsEntry } from '#/shared/types/viking-fs'
import { Button } from '#/shared/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '#/shared/ui/dialog'

import { AgentPanel } from '#/features/workbench/filesystem/components/agent-panel'
import { FilesystemResizeHandle } from '#/features/workbench/filesystem/components/filesystem-resize-handle'
import { DeleteDocumentDialog } from './components/delete-document-dialog'
import { DataManagementDialog } from '#/features/workbench/filesystem/components/data-management-dialog'
import { DeleteResourceDialog } from '#/features/workbench/filesystem/components/delete-resource-dialog'
import { SnapshotComparisonDialog } from '#/features/workbench/filesystem/components/snapshot-comparison-dialog'
import { TransferResourceDialog } from '#/features/workbench/filesystem/components/transfer-resource-dialog'
import type { ResourceTransferOperation } from '#/features/workbench/filesystem/components/transfer-resource-dialog'
import { WorkbenchConsole } from '#/features/workbench/filesystem/components/workbench-console'
import {
  FILESYSTEM_MAIN_MIN_WIDTH,
  FILESYSTEM_RIGHT_COLLAPSED_STORAGE_KEY,
  FILESYSTEM_RIGHT_WIDTH,
  FILESYSTEM_RIGHT_WIDTH_STORAGE_KEY,
  ROOT_URI,
} from '#/features/workbench/filesystem/lib/constants'
import type {
  FilesystemPanel,
  ResourceOpenHandler,
} from '#/shared/lib/filesystem-search'
import {
  clampNumber,
  cleanVikingUri,
  createEntryFromUri,
  directoryLevelFromUri,
  isDirectoryLevelFile,
  normalizeFilesystemResourceUri,
  readStoredNumber,
} from '#/features/workbench/filesystem/lib/utils'
import { isHostedProvider } from '#/shared/lib/studio-service'

const routeApi = getRouteApi('/filesystem')

export function FilesystemRoute() {
  const { t } = useTranslation(['filesystem', 'resources', 'tasksPage'])
  const { provider } = useStudioService()
  const canUseLocalTools = provider === 'opensource'
  const canUseCliPanel = canUseLocalTools || isHostedProvider(provider)
  const { identityScopeKey } = useAppConnection()
  const queryClient = useQueryClient()
  const search = routeApi.useSearch()
  const navigate = useNavigate({ from: '/filesystem' })
  const initialCurrentUri = useMemo(
    () =>
      search.file
        ? normalizeDirUri(parentUri(search.file))
        : normalizeDirUri(search.uri || ROOT_URI),
    [search.file, search.uri],
  )

  const [currentUri, setCurrentUri] = useState(initialCurrentUri)
  const [selectedFile, setSelectedFile] = useState<VikingFsEntry | null>(() =>
    search.file && !isDirectoryLevelFile(search.file)
      ? createEntryFromUri(search.file, false)
      : createEntryFromUri(initialCurrentUri, true),
  )
  const selectedFileRef = useRef(selectedFile)
  selectedFileRef.current = selectedFile
  const browserRef = useRef<FileBrowserHandle>(null)
  const textEditorRef = useRef<WorkbenchTextEditorHandle>(null)
  const refreshPending = useRef(false)
  const [refreshKey, setRefreshKey] = useState(0)
  const [activePanel, setActivePanel] = useState<FilesystemPanel>(
    isHostedProvider(provider) ? 'terminal' : (search.panel ?? 'agent'),
  )
  const [actionPanelOpen, setActionPanelOpen] = useState(false)
  const isCompactLayout = useIsCompactFilesystemLayout()
  const [uploadDialogOpen, setUploadDialogOpen] = useState(
    () => search.upload ?? false,
  )
  const [importEntry, setImportEntry] = useState<ResourceImportEntry>()
  const [skillImportScope, setSkillImportScope] = useState<string>()
  const [uploadTarget, setUploadTarget] = useState<{
    scope: string
    uri: string
  }>()
  const {
    dirtyRef,
    onDirtyChange: handleDirtyChange,
    confirmNavigation: confirmDocumentNavigation,
  } = useDocumentGuard(selectedFile?.uri, t('ide.discard'))
  const handleEditingStateChange = useCallback(
    (editing: boolean, dirty: boolean) => {
      handleDirtyChange(dirty)
      if (editing) return

      if (refreshPending.current) {
        refreshPending.current = false
        setRefreshKey((key) => key + 1)
      }
    },
    [handleDirtyChange],
  )
  const confirmTextEditorLeave = useCallback(
    () => textEditorRef.current?.confirmLeave() ?? true,
    [],
  )
  const finishTextEditing = useCallback(
    () => handleEditingStateChange(false, false),
    [handleEditingStateChange],
  )
  useBlocker({
    shouldBlockFn: ({ current, next }) => {
      const previousDocument = current.search as { file?: string; uri?: string }
      const nextDocument = next.search as { file?: string; uri?: string }
      if (
        current.pathname === next.pathname &&
        previousDocument.file === nextDocument.file &&
        previousDocument.uri === nextDocument.uri
      )
        return false
      if (textEditorRef.current?.active) return !confirmTextEditorLeave()
      return (
        Boolean(browserRef.current?.getEditor()?.busy) ||
        !confirmDocumentNavigation()
      )
    },
    enableBeforeUnload: () => dirtyRef.current,
  })
  const [findPaletteOpen, setFindPaletteOpen] = useState(false)
  const [resourceDialogOpen, setResourceDialogOpen] = useState(false)
  const [sharedResourceAction, setSharedResourceAction] = useState<
    ResourceTransferOperation | 'delete' | null
  >(null)
  const [compileSource, setCompileSource] = useState<{
    scope: string
    uri: string
  } | null>(null)
  const [dataManagementMode, setDataManagementMode] = useState<
    'history' | 'transfer' | 'compare' | null
  >(null)
  const [deleteTarget, setDeleteTarget] = useState<{
    uri: string
    name: string
    dirty: boolean
  } | null>(null)
  const [transferTab, setTransferTab] = useState<'import' | 'export'>('export')
  const layoutRef = useRef<HTMLDivElement>(null)
  const [rightWidth, setRightWidth] = useState(() =>
    readStoredNumber(
      FILESYSTEM_RIGHT_WIDTH_STORAGE_KEY,
      FILESYSTEM_RIGHT_WIDTH.default,
      FILESYSTEM_RIGHT_WIDTH.min,
      FILESYSTEM_RIGHT_WIDTH.max,
    ),
  )
  const [resizing, setResizing] = useState(false)
  const [rightCollapsed, setRightCollapsed] = useState(
    () =>
      provider === 'opensource' &&
      typeof window !== 'undefined' &&
      window.localStorage.getItem(FILESYSTEM_RIGHT_COLLAPSED_STORAGE_KEY) ===
        '1',
  )
  const toggleRightCollapsed = useCallback(
    () =>
      setRightCollapsed((collapsed) => {
        window.localStorage.setItem(
          FILESYSTEM_RIGHT_COLLAPSED_STORAGE_KEY,
          collapsed ? '0' : '1',
        )
        return !collapsed
      }),
    [],
  )
  const activeResizeTeardownRef = useRef<(() => void) | null>(null)
  const rightWidthRef = useRef(rightWidth)
  rightWidthRef.current = rightWidth

  const refreshBrowser = useCallback(() => {
    if (
      browserRef.current?.getEditor()?.editing ||
      textEditorRef.current?.active
    ) {
      refreshPending.current = true
      return
    }
    setRefreshKey((key) => key + 1)
  }, [])
  const { activeTaskCount, hasActiveTasks, isRefreshingTasks } =
    useResourceUpload()
  const { invalidateAll, invalidateList } = useInvalidateVikingFs()
  const handleDocumentSaved = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: ['agent-experience-list', identityScopeKey],
    })
    void invalidateAll()
  }, [identityScopeKey, queryClient, invalidateAll])

  const syncSearch = useCallback(
    (next: {
      file?: string
      panel?: FilesystemPanel
      session?: string
      upload?: boolean
      uri?: string
    }) => {
      navigate({
        replace: true,
        search: (prev) => {
          const merged: Record<string, unknown> = { ...prev, ...next }
          return Object.fromEntries(
            Object.entries(merged).filter(([, value]) => value !== undefined),
          )
        },
      })
    },
    [navigate],
  )

  const navigationVersion = useRef(0)
  useEffect(() => {
    return () => {
      navigationVersion.current += 1
    }
  }, [identityScopeKey, search.file, search.uri])

  useEffect(() => {
    const normalized = search.file
      ? normalizeDirUri(parentUri(search.file))
      : normalizeDirUri(search.uri || ROOT_URI)
    const nextEntry =
      search.file && !isDirectoryLevelFile(search.file)
        ? createEntryFromUri(search.file, false)
        : createEntryFromUri(normalized, true)
    setCurrentUri(normalized)
    setSelectedFile((previous) =>
      previous &&
      previous.uri === nextEntry.uri &&
      previous.isDir === nextEntry.isDir &&
      (previous.sizeBytes !== null || Boolean(previous.modTime))
        ? previous
        : nextEntry,
    )
  }, [search.file, search.uri])

  useEffect(() => {
    if (isHostedProvider(provider)) {
      setActivePanel('terminal')
      setRightCollapsed(false)
    } else {
      setActivePanel(search.panel ?? 'agent')
    }
  }, [provider, search.panel])

  useEffect(() => {
    if (search.upload) {
      setUploadDialogOpen(true)
    }
  }, [search.upload])

  const openResourceImport = useCallback((entry: ResourceImportEntry) => {
    setUploadTarget(undefined)
    setImportEntry(entry)
    setUploadDialogOpen(true)
  }, [])
  const openLocalResourceImport = useCallback(
    () => openResourceImport({ mode: 'upload' }),
    [openResourceImport],
  )
  const onOpenLocalResourceImport = canUseLocalTools
    ? openLocalResourceImport
    : undefined

  const handleUploadDialogOpenChange = useCallback(
    (open: boolean) => {
      setUploadDialogOpen(open)
      if (!open) {
        setUploadTarget(undefined)
        setImportEntry(undefined)
      }
      if (!open && search.upload) {
        syncSearch({ upload: undefined })
      }
    },
    [search.upload, syncSearch],
  )

  const revealResource = useCallback(
    async (rawUri: string, expandPath = false) => {
      const cleaned = cleanVikingUri(rawUri)
      if (!cleaned) return

      const targetUri = normalizeFilesystemResourceUri(cleaned)
      const version = ++navigationVersion.current
      try {
        const stat = await fetchFsStat(targetUri, { throwOnError: true })
        if (version !== navigationVersion.current) return
        const isDir = stat.isDir || targetUri.endsWith('/')
        const normalized = isDir
          ? normalizeDirUri(targetUri)
          : normalizeFileUri(targetUri)
        const nextCurrentUri = isDir
          ? normalizeDirUri(normalized)
          : normalizeDirUri(parentUri(normalized))

        const browserUri = normalizeFileUri(normalized)
        const current = selectedFileRef.current
        const isCurrent =
          current && normalizeFileUri(current.uri) === browserUri
        const level = directoryLevelFromUri(cleaned)
        if (expandPath || level) {
          const resourceUri = level
            ? `${normalizeDirUri(normalized)}${level === 'l0' ? '.abstract.md' : '.overview.md'}`
            : browserUri
          const opened = await browserRef.current?.openResource(resourceUri)
          if (version !== navigationVersion.current) return
          if (
            opened !== true &&
            (dirtyRef.current ||
              browserRef.current?.getEditor()?.busy ||
              textEditorRef.current?.busy)
          )
            return
        }
        if (!isCurrent) {
          // FileBrowser confirms before reporting a selection or opening a resource.
          handleDirtyChange(false)
          const entry = {
            ...stat,
            isDir,
            name: stat.name || fileNameFromUri(normalized),
            uri: normalized,
          }
          selectedFileRef.current = entry
          setCurrentUri(nextCurrentUri)
          setSelectedFile(entry)
          syncSearch({
            file: isDir ? undefined : normalized,
            uri: nextCurrentUri,
          })
        }
        queryClient.setQueryData(
          ['viking-fs-stat', identityScopeKey, normalized],
          { ...stat, isDir },
        )
      } catch (error) {
        if (version === navigationVersion.current)
          showErrorToast(error, t('readFailed', { uri: cleaned }))
      }
    },
    [syncSearch, t, dirtyRef, handleDirtyChange, identityScopeKey, queryClient],
  )

  const openExternalResource = useCallback(
    (uri: string) => revealResource(uri, true),
    [revealResource],
  )

  const handlePanelChange = useCallback(
    (panel: FilesystemPanel) => {
      if (isHostedProvider(provider) && panel !== 'terminal') return
      setActivePanel(panel)
      syncSearch({ panel })
    },
    [provider, syncSearch],
  )

  const handleOpenActionPanel = useCallback(
    (panel: FilesystemPanel) => {
      handlePanelChange(panel)
      setActionPanelOpen(true)
    },
    [handlePanelChange],
  )

  const handleOpenProcessingTasks = useCallback(() => {
    const { file, uri, panel, session } = search
    void navigate({ to: '/tasks', search: { file, uri, panel, session } })
  }, [navigate, search])

  const handleNavigateDirectory = useCallback(
    (rawUri: string) => {
      navigationVersion.current += 1
      const normalized = normalizeDirUri(rawUri)
      if (!confirmTextEditorLeave() || !confirmDocumentNavigation(normalized))
        return
      setCurrentUri(normalized)
      setSelectedFile(createEntryFromUri(normalized, true))
      syncSearch({ file: undefined, uri: normalized })
      refreshBrowser()
    },
    [
      syncSearch,
      confirmDocumentNavigation,
      confirmTextEditorLeave,
      refreshBrowser,
    ],
  )

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      // FileBrowser owns Cmd/Ctrl+K. Keep Cmd/Ctrl+F scoped to the current directory.
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'f')
        return
      if (event.target instanceof Element && event.target.closest('.cm-editor'))
        return
      event.preventDefault()
      setFindPaletteOpen(true)
    }

    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [])

  const selectedUri = selectedFile?.uri ?? currentUri
  const selectedIsDirectory = selectedFile?.isDir ?? true
  const sharedResourceScope = `${identityScopeKey}:${selectedUri}`
  const sharedResourceScopeRef = useRef(sharedResourceScope)
  sharedResourceScopeRef.current = sharedResourceScope
  const transferUri = selectedIsDirectory
    ? selectedUri
    : normalizeDirUri(parentUri(selectedUri))
  useEffect(() => {
    setDataManagementMode(null)
    setResourceDialogOpen(false)
    setSharedResourceAction(null)
  }, [identityScopeKey, selectedUri])
  const canManageSharedResource =
    canUseLocalTools &&
    normalizeFileUri(selectedUri).startsWith('viking://resources/')
  const importDirectoryUri = normalizeDirUri(transferUri)
  const canTransferSelectedUri =
    /^viking:\/\/(?:resources|user\/[^/]+\/resources)\//.test(
      importDirectoryUri,
    )
  const isLocalResourceDirectory =
    canUseLocalTools && selectedIsDirectory && canTransferSelectedUri
  const directoryStat = useQuery({
    queryKey: ['viking-fs-stat', identityScopeKey, importDirectoryUri],
    queryFn: () => fetchFsStat(importDirectoryUri, { throwOnError: true }),
    enabled:
      canTransferSelectedUri ||
      (selectedIsDirectory &&
        selectedUri !== ROOT_URI &&
        !isSystemUri(selectedUri)),
    staleTime: 30_000,
    retry: false,
  })
  const directoryAccess = directoryStat.data?.access
  // Older servers omit access. Keep their existing behavior after a successful stat.
  const canImportIntoDirectory =
    directoryStat.isSuccess &&
    directoryStat.data.isDir &&
    (directoryAccess === 'write' ||
      directoryAccess === 'manage' ||
      directoryAccess === undefined)
  const specialDirectory =
    selectedIsDirectory && usesWorkbenchDirectoryView(selectedUri)
  const specialExperience =
    canUseLocalTools && needsExperienceDetailTab(selectedUri)
  const structuredFile = !selectedIsDirectory && /\.jsonl$/i.test(selectedUri)
  const fileKind = detectFileType(selectedUri)
  const textFile =
    !selectedIsDirectory &&
    !isSystemUri(selectedUri) &&
    !isDirectoryLevelFile(selectedUri) &&
    !/\/experiences(?:\/|$)/i.test(selectedUri) &&
    fileKind !== 'image' &&
    fileKind !== 'binary'
  const fileStat = useQuery({
    queryKey: ['viking-fs-stat', identityScopeKey, selectedUri],
    queryFn: () => fetchFsStat(selectedUri, { throwOnError: true }),
    enabled: textFile,
    staleTime: 30_000,
    retry: false,
  })
  const fileAccess = fileStat.data?.access
  // A successful stat from older servers can omit access. Writes remain enforced by the API.
  const canEditFile =
    textFile &&
    fileStat.isSuccess &&
    !fileStat.data.isDir &&
    (fileAccess === undefined ||
      fileAccess === 'write' ||
      fileAccess === 'manage')
  const nativeTextEditor = /\.(?:md|json|jsonl|txt|yaml|yml)$/i.test(
    selectedUri,
  )
  const resourceDialogTitle = specialDirectory
    ? t('ide.directoryContents')
    : structuredFile
      ? t('ide.structuredPreview')
      : t('resources:filePreview.edit')
  const layoutStyle = useMemo(
    () =>
      ({
        '--filesystem-right-width': `${rightWidth}px`,
      }) as CSSProperties,
    [rightWidth],
  )

  const handleResizeStart = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      setResizing(true)

      const startX = event.clientX
      const startRightWidth = rightWidthRef.current
      const layoutRect = layoutRef.current?.getBoundingClientRect()

      const maxWidth = Math.max(
        FILESYSTEM_RIGHT_WIDTH.min,
        Math.min(
          FILESYSTEM_RIGHT_WIDTH.max,
          (layoutRect?.width ?? 0) - FILESYSTEM_MAIN_MIN_WIDTH,
        ),
      )

      const onMove = (moveEvent: PointerEvent) => {
        const nextWidth = clampNumber(
          startRightWidth - (moveEvent.clientX - startX),
          FILESYSTEM_RIGHT_WIDTH.min,
          maxWidth,
        )
        setRightWidth(nextWidth)
        window.localStorage.setItem(
          FILESYSTEM_RIGHT_WIDTH_STORAGE_KEY,
          String(nextWidth),
        )
      }

      const onUp = () => {
        activeResizeTeardownRef.current = null
        setResizing(false)
        document.removeEventListener('pointermove', onMove)
        document.removeEventListener('pointerup', onUp)
        document.removeEventListener('pointercancel', onUp)
        document.body.style.cursor = ''
        document.body.style.userSelect = ''
      }

      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
      document.addEventListener('pointermove', onMove)
      document.addEventListener('pointerup', onUp)
      document.addEventListener('pointercancel', onUp)
      activeResizeTeardownRef.current = onUp
    },
    [],
  )

  useEffect(() => {
    return () => {
      // Tear down any in-flight drag so the document listeners don't outlive
      // the component when it unmounts mid-resize.
      activeResizeTeardownRef.current?.()
    }
  }, [])

  const resourceActions: FilePreviewAction[] = []
  if (specialDirectory || (structuredFile && !canEditFile)) {
    resourceActions.push({
      key: 'studio-resource-detail',
      icon: <PencilIcon size={16} />,
      label: resourceDialogTitle,
      onClick: () => setResourceDialogOpen(true),
    })
  }
  if (specialExperience) {
    resourceActions.push({
      key: 'studio-experience-detail',
      icon: <BarChart3Icon size={16} />,
      label: t('ide.experienceDetails'),
      onClick: () =>
        navigate({
          to: '/agent-experience/$experienceUri',
          params: { experienceUri: selectedUri },
        }),
    })
  }
  resourceActions.push({
    key: 'studio-history',
    icon: <HistoryIcon size={16} />,
    label: t('dataManagement:historyMenu'),
    onClick: () => setDataManagementMode('history'),
  })

  const transferActions: FilePreviewAction[] = canTransferSelectedUri
    ? [
        ...(canImportIntoDirectory
          ? [
              {
                key: 'studio-import-pack',
                icon: <DownloadIcon size={16} />,
                label: t('dataManagement:importMenu'),
                onClick: () => {
                  setTransferTab('import')
                  setDataManagementMode('transfer')
                },
              },
            ]
          : []),
        {
          key: 'studio-export-pack',
          icon: <UploadIcon size={16} />,
          label: t('dataManagement:exportMenu'),
          onClick: () => {
            setTransferTab('export')
            setDataManagementMode('transfer')
          },
        },
      ]
    : []
  if (isLocalResourceDirectory && canImportIntoDirectory) {
    transferActions.push({
      key: 'studio-add-resource',
      icon: <UploadIcon size={16} />,
      label: t('explorer.addResource'),
      onClick: () => {
        setUploadTarget({ scope: identityScopeKey, uri: importDirectoryUri })
        setUploadDialogOpen(true)
      },
    })
  }
  if (isLocalResourceDirectory) {
    transferActions.push({
      key: 'studio-compile-folder',
      icon: <WandSparkles size={16} />,
      label: t('compile:compileThisFolder'),
      onClick: () =>
        setCompileSource({ scope: identityScopeKey, uri: selectedUri }),
    })
  }

  const sharedResourceActions: FilePreviewAction[] = canManageSharedResource
    ? [
        {
          key: 'studio-copy-shared-resource',
          icon: <CopyIcon size={16} />,
          label: t('transferResource.copyButton'),
          onClick: () => setSharedResourceAction('copy'),
        },
        {
          key: 'studio-move-shared-resource',
          icon: <PencilIcon size={16} />,
          label: t('transferResource.moveButton'),
          onClick: () => {
            if (dirtyRef.current && !window.confirm(t('ide.discard'))) return
            setSharedResourceAction('move')
          },
        },
        {
          key: 'studio-delete-shared-resource',
          icon: <Trash2Icon size={16} />,
          label: t('deleteResource.button'),
          className: styles.deleteAction,
          onClick: () => setSharedResourceAction('delete'),
        },
      ]
    : []

  const deleteActions: FilePreviewAction[] =
    selectedFile &&
    !selectedIsDirectory &&
    !isSystemUri(selectedUri) &&
    !canManageSharedResource
      ? [
          {
            key: 'studio-delete',
            icon: <Trash2Icon size={16} />,
            label: t('dataManagement:deleteDocument'),
            className: styles.deleteAction,
            onClick: () =>
              setDeleteTarget({
                uri: selectedFile.uri,
                name: selectedFile.name,
                dirty: dirtyRef.current,
              }),
          },
        ]
      : []

  const handleSharedResourceChange = (
    targetUri?: string,
    isDirectory = true,
  ) => {
    if (targetUri && selectedFileRef.current?.uri === selectedUri) {
      navigationVersion.current += 1
      const nextUri = isDirectory
        ? normalizeDirUri(targetUri)
        : normalizeFileUri(targetUri)
      const directory = isDirectory
        ? nextUri
        : normalizeDirUri(parentUri(nextUri))
      const entry = createEntryFromUri(nextUri, isDirectory)
      textEditorRef.current?.clearActive()
      handleDirtyChange(false)
      selectedFileRef.current = entry
      setSelectedFile(entry)
      setCurrentUri(directory)
      syncSearch({ file: isDirectory ? undefined : nextUri, uri: directory })
    }
    refreshBrowser()
    void invalidateAll()
  }
  const handleSharedResourceDialogChange = (open: boolean) => {
    if (!open && sharedResourceScopeRef.current === sharedResourceScope) {
      setSharedResourceAction(null)
    }
  }

  return (
    <div className={styles.workbench}>
      <StudioHeaderActions>
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          className="relative size-8 rounded-full text-foreground/80"
          title={t('title', { ns: 'tasksPage' })}
          aria-label={t('title', { ns: 'tasksPage' })}
          onClick={handleOpenProcessingTasks}
        >
          <GalleryVerticalEndIcon
            className={
              hasActiveTasks || isRefreshingTasks
                ? 'size-[18px] text-primary'
                : 'size-[18px]'
            }
          />
          {activeTaskCount > 0 ? (
            <span className="absolute -top-1 -right-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-primary px-1 text-[10px] leading-none text-primary-foreground">
              {activeTaskCount}
            </span>
          ) : null}
        </Button>
      </StudioHeaderActions>
      <div ref={layoutRef} className={styles.layout} style={layoutStyle}>
        <FooterMetaContext.Provider
          value={
            canEditFile && !nativeTextEditor
              ? () => (
                  <WorkbenchTextEditor
                    key={sharedResourceScope}
                    ref={textEditorRef}
                    uri={selectedUri}
                    onDirtyChange={handleDirtyChange}
                    onSettled={finishTextEditing}
                    onSaved={() => {
                      handleDocumentSaved()
                      void browserRef.current
                        ?.refresh?.()
                        .catch(() => undefined)
                    }}
                  />
                )
              : undefined
          }
        >
          <ImportEntryContext.Provider
            value={
              canUseLocalTools
                ? ({ trigger }) => (
                    <ResourceImportMenu
                      trigger={trigger}
                      onImport={openResourceImport}
                      onImportSkill={() =>
                        setSkillImportScope(identityScopeKey)
                      }
                      onManageSync={() => void navigate({ to: '/watches' })}
                      onManageCompileSchedules={() =>
                        void navigate({
                          to: '/compile',
                          search: { tab: 'schedules' },
                        })
                      }
                    />
                  )
                : undefined
            }
          >
            <WorkbenchFileBrowser
              key={`${identityScopeKey}:${refreshKey}`}
              ref={browserRef}
              readOnly={
                selectedIsDirectory
                  ? !canImportIntoDirectory
                  : !canEditFile || !nativeTextEditor
              }
              editing={{
                confirmLeave: confirmTextEditorLeave,
                onStateChange: handleEditingStateChange,
              }}
              onDocumentSaved={handleDocumentSaved}
              onKeyDownCapture={(event) => {
                const actions = browserRef.current?.getEditor()
                if (
                  !actions?.editing ||
                  !(event.metaKey || event.ctrlKey) ||
                  event.key.toLowerCase() !== 's'
                )
                  return
                event.preventDefault()
                if (!actions.busy) void actions.save()
              }}
              previewActions={{
                items: (actions) => {
                  const excluded = new Set(['delete', 'history', 'importPack'])
                  const defaultItems: Array<
                    FilePreviewAction | readonly FilePreviewAction[]
                  > = []
                  for (const entry of actions.defaultActions) {
                    if ('key' in entry) {
                      if (!excluded.has(entry.key)) defaultItems.push(entry)
                    } else {
                      const kept = entry.filter(
                        (item) => !excluded.has(item.key),
                      )
                      if (kept.length) defaultItems.push(kept)
                    }
                  }
                  return [
                    ...defaultItems,
                    ...(selectedFile ? [resourceActions, transferActions] : []),
                    sharedResourceActions,
                    deleteActions,
                  ]
                },
              }}
              slots={{
                dashboard: canUseLocalTools ? undefined : null,
                importResources: canUseLocalTools ? ImportEntry : undefined,
                footerMeta:
                  canEditFile && !nativeTextEditor
                    ? FooterEditorMeta
                    : undefined,
              }}
              uri={normalizeFileUri(selectedUri)}
              onNavigate={({ uri, kind }) => {
                if (kind === 'missing' || kind === 'reselect') return
                if (
                  uri &&
                  normalizeFileUri(uri) !==
                    normalizeFileUri(
                      selectedFileRef.current?.uri ?? selectedUri,
                    )
                )
                  void revealResource(uri)
              }}
            />
          </ImportEntryContext.Provider>
        </FooterMetaContext.Provider>
        {canUseCliPanel && (isCompactLayout || rightCollapsed) ? (
          <Button
            variant="ghost"
            size="icon-sm"
            title={t('actionPanel.expand')}
            onClick={() =>
              isCompactLayout
                ? handleOpenActionPanel(activePanel)
                : toggleRightCollapsed()
            }
          >
            <PanelRightOpenIcon className="size-4" />
          </Button>
        ) : null}
        {canUseCliPanel && !rightCollapsed ? (
          <FilesystemResizeHandle
            active={resizing}
            label={t('resizeAction')}
            onPointerDown={handleResizeStart}
          />
        ) : null}

        {!isCompactLayout && canUseCliPanel && !rightCollapsed ? (
          <aside className={styles.assistant}>
            <FilesystemActionPanel
              activePanel={activePanel}
              onCollapse={toggleRightCollapsed}
              onOpenResource={openExternalResource}
              onOpenLocalResourceImport={onOpenLocalResourceImport}
              onFilesystemWrite={refreshBrowser}
              onPanelChange={handlePanelChange}
              onSessionChange={(sessionId) =>
                syncSearch({ session: sessionId.trim() || undefined })
              }
              sessionId={search.session}
              showAgentTab={canUseLocalTools}
            />
          </aside>
        ) : null}
      </div>

      {canUseCliPanel && isCompactLayout ? (
        <FilesystemMobileActionScreen
          activePanel={activePanel}
          onClose={() => setActionPanelOpen(false)}
          onOpenResource={openExternalResource}
          onOpenLocalResourceImport={onOpenLocalResourceImport}
          onFilesystemWrite={refreshBrowser}
          onPanelChange={handlePanelChange}
          onSessionChange={(sessionId) =>
            syncSearch({ session: sessionId.trim() || undefined })
          }
          open={actionPanelOpen}
          sessionId={search.session}
          showAgentTab={canUseLocalTools}
        />
      ) : null}

      {canUseLocalTools ? (
        <>
          <Dialog
            open={uploadDialogOpen}
            onOpenChange={handleUploadDialogOpenChange}
          >
            <DialogContent
              data-workbench-overlay
              className="flex max-h-[min(86dvh,760px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-4xl"
            >
              <DialogHeader className="shrink-0 border-b px-6 py-5">
                <DialogTitle className="text-xl">
                  {t('addResource.title')}
                </DialogTitle>
                <DialogDescription>
                  {t('addResource.description')}
                </DialogDescription>
              </DialogHeader>
              <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
                <AddResourceForm
                  key={identityScopeKey}
                  initialMode={importEntry?.mode}
                  initialRemoteResourceType={
                    importEntry?.mode === 'remote'
                      ? importEntry.source
                      : undefined
                  }
                  initialWatchEnabled={
                    importEntry?.mode === 'remote' && importEntry.sync
                  }
                  watchRequired={
                    importEntry?.mode === 'remote' && importEntry.sync
                  }
                  initialTargetUri={
                    uploadTarget?.scope === identityScopeKey
                      ? uploadTarget.uri
                      : undefined
                  }
                  onSubmitted={() => {
                    handleUploadDialogOpenChange(false)
                    refreshBrowser()
                    void invalidateList()
                    toast.success(t('addResource.submitted'))
                  }}
                />
              </div>
            </DialogContent>
          </Dialog>
          {skillImportScope === identityScopeKey ? (
            <ImportSkillDialog
              open
              onOpenChange={(open) => {
                if (!open) setSkillImportScope(undefined)
              }}
              onAdded={() => {
                refreshBrowser()
                void invalidateList()
                void queryClient.invalidateQueries({
                  queryKey: ['skills', identityScopeKey],
                })
              }}
            />
          ) : null}
        </>
      ) : null}
      {selectedFile && resourceDialogOpen ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && confirmDocumentNavigation())
              setResourceDialogOpen(false)
          }}
        >
          <DialogContent className="flex h-[min(80svh,760px)] max-w-[min(90vw,64rem)] flex-col overflow-hidden">
            <DialogHeader>
              <DialogTitle>{resourceDialogTitle}</DialogTitle>
              <DialogDescription className="truncate">
                {selectedUri}
              </DialogDescription>
            </DialogHeader>
            <div className="flex min-h-0 flex-1 flex-col overflow-auto">
              {specialDirectory ? (
                <WorkbenchDirectory
                  uri={selectedUri}
                  onNavigate={openExternalResource}
                />
              ) : (
                <SharedFilePreview
                  file={selectedFile}
                  readOnly
                  onNavigate={openExternalResource}
                  onDirtyChange={handleDirtyChange}
                  onSaved={handleDocumentSaved}
                />
              )}
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
      {compileSource?.scope === identityScopeKey && (
        <CompileForm
          key={`${identityScopeKey}:${compileSource.uri}`}
          sourceUri={compileSource.uri}
          onClose={() => setCompileSource(null)}
        />
      )}
      {deleteTarget ? (
        <DeleteDocumentDialog
          key={`${identityScopeKey}:${deleteTarget.uri}`}
          {...deleteTarget}
          onClose={() => setDeleteTarget(null)}
          onDeleted={(uri) => {
            setDeleteTarget(null)
            if (selectedFileRef.current?.uri === uri) {
              textEditorRef.current?.clearActive()
              handleDirtyChange(false)
              setSelectedFile(null)
              const directory = normalizeDirUri(parentUri(uri))
              setCurrentUri(directory)
              syncSearch({ file: undefined, uri: directory })
            }
            refreshBrowser()
            toast.success(t('dataManagement:documentDeleted'))
            void invalidateAll()
          }}
        />
      ) : null}
      {canManageSharedResource && sharedResourceAction === 'delete' ? (
        <DeleteResourceDialog
          key={sharedResourceScope}
          open
          onOpenChange={handleSharedResourceDialogChange}
          uri={selectedUri}
          isDirectory={selectedIsDirectory}
          dirty={dirtyRef.current}
          onDeleted={({ semanticStatus }) => {
            if (sharedResourceScopeRef.current !== sharedResourceScope) return
            handleSharedResourceChange(parentUri(selectedUri))
            if (semanticStatus === 'failed') {
              toast.warning(t('deleteResource.deletedIndexFailed'))
            } else {
              toast.success(t('deleteResource.deleted'))
            }
          }}
        />
      ) : null}
      {canManageSharedResource &&
      (sharedResourceAction === 'copy' || sharedResourceAction === 'move') ? (
        <TransferResourceDialog
          key={sharedResourceScope}
          open
          onOpenChange={handleSharedResourceDialogChange}
          operation={sharedResourceAction}
          uri={selectedUri}
          isDirectory={selectedIsDirectory}
          onCompleted={(targetUri) => {
            if (sharedResourceScopeRef.current !== sharedResourceScope) return
            if (sharedResourceAction === 'move') {
              handleSharedResourceChange(targetUri, selectedIsDirectory)
              toast.success(t('transferResource.moved'))
            } else {
              handleSharedResourceChange()
              toast.success(t('transferResource.copied'))
            }
          }}
        />
      ) : null}
      {dataManagementMode === 'compare' ? (
        <SnapshotComparisonDialog
          key={`${identityScopeKey}:${selectedUri}:compare`}
          onClose={() => setDataManagementMode(null)}
          uri={selectedUri}
        />
      ) : dataManagementMode ? (
        <DataManagementDialog
          key={`${identityScopeKey}:${dataManagementMode === 'transfer' ? transferUri : selectedUri}:${dataManagementMode}:${transferTab}`}
          mode={dataManagementMode}
          initialTransferTab={transferTab}
          allowImport={canImportIntoDirectory}
          onClose={() => setDataManagementMode(null)}
          onCompare={() => setDataManagementMode('compare')}
          onChanged={() => {
            refreshBrowser()
            void invalidateAll()
          }}
          uri={dataManagementMode === 'transfer' ? transferUri : selectedUri}
          isDirectory={dataManagementMode === 'transfer' || selectedIsDirectory}
        />
      ) : null}
      <FindPalette
        ide
        open={findPaletteOpen}
        onClose={() => setFindPaletteOpen(false)}
        onNavigate={openExternalResource}
        onNavigateDir={handleNavigateDirectory}
        scopeUri={currentUri}
      />
    </div>
  )
}

function useIsCompactFilesystemLayout() {
  const [isCompact, setIsCompact] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(max-width: 1279px)').matches
      : false,
  )

  useEffect(() => {
    if (typeof window.matchMedia !== 'function') {
      return
    }
    const mql = window.matchMedia('(max-width: 1279px)')
    const onChange = () => setIsCompact(mql.matches)
    onChange()
    mql.addEventListener('change', onChange)
    return () => mql.removeEventListener('change', onChange)
  }, [])

  return isCompact
}

function FilesystemActionPanel({
  activePanel,
  onCollapse,
  onOpenResource,
  onOpenLocalResourceImport,
  onFilesystemWrite,
  onPanelChange,
  onSessionChange,
  sessionId,
  showAgentTab,
}: {
  activePanel: FilesystemPanel
  onCollapse: () => void
  onOpenResource: ResourceOpenHandler
  onOpenLocalResourceImport?: () => void
  onFilesystemWrite: () => void
  onPanelChange: (panel: FilesystemPanel) => void
  onSessionChange: (sessionId: string) => void
  sessionId?: string
  showAgentTab: boolean
}) {
  const { t } = useTranslation('filesystem')
  const collapseButton = (
    <Button
      type="button"
      size="icon-sm"
      variant="ghost"
      className="shrink-0"
      title={t('actionPanel.collapse')}
      aria-label={t('actionPanel.collapse')}
      data-collapse-panel=""
      onClick={onCollapse}
    >
      <PanelRightCloseIcon className="size-4" />
    </Button>
  )
  return (
    <FilesystemActionContent
      activePanel={activePanel}
      onOpenResource={onOpenResource}
      onOpenLocalResourceImport={onOpenLocalResourceImport}
      onFilesystemWrite={onFilesystemWrite}
      onPanelChange={onPanelChange}
      onSessionChange={onSessionChange}
      sessionId={sessionId}
      showAgentTab={showAgentTab}
      trailingAction={collapseButton}
    />
  )
}

function FilesystemMobileActionScreen({
  activePanel,
  onClose,
  onOpenResource,
  onOpenLocalResourceImport,
  onFilesystemWrite,
  onPanelChange,
  onSessionChange,
  open,
  sessionId,
  showAgentTab,
}: {
  activePanel: FilesystemPanel
  onClose: () => void
  onOpenResource: ResourceOpenHandler
  onOpenLocalResourceImport?: () => void
  onFilesystemWrite: () => void
  onPanelChange: (panel: FilesystemPanel) => void
  onSessionChange: (sessionId: string) => void
  open: boolean
  sessionId?: string
  showAgentTab: boolean
}) {
  const { t } = useTranslation('resources')
  if (!open) return null

  return (
    <div className="fixed inset-0 z-50 flex min-h-0 flex-col bg-background pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] xl:hidden">
      <FilesystemActionContent
        activePanel={activePanel}
        onOpenResource={onOpenResource}
        onOpenLocalResourceImport={onOpenLocalResourceImport}
        onFilesystemWrite={onFilesystemWrite}
        onPanelChange={onPanelChange}
        onSessionChange={onSessionChange}
        sessionId={sessionId}
        showAgentTab={showAgentTab}
        leadingAction={
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            title={t('dirBrowser.back')}
            aria-label={t('dirBrowser.back')}
            onClick={onClose}
          >
            <ArrowLeftIcon className="size-4" />
          </Button>
        }
      />
    </div>
  )
}

function FilesystemActionContent({
  activePanel,
  onOpenResource,
  onOpenLocalResourceImport,
  onFilesystemWrite,
  onPanelChange,
  onSessionChange,
  sessionId,
  showAgentTab,
  leadingAction,
  trailingAction,
}: {
  activePanel: FilesystemPanel
  onOpenResource: ResourceOpenHandler
  onOpenLocalResourceImport?: () => void
  onFilesystemWrite: () => void
  onPanelChange: (panel: FilesystemPanel) => void
  onSessionChange: (sessionId: string) => void
  sessionId?: string
  showAgentTab: boolean
  leadingAction?: ReactNode
  trailingAction?: ReactNode
}) {
  const toolbar = (
    <div className="flex min-w-0 items-center justify-end gap-2">
      {leadingAction}
      {trailingAction}
    </div>
  )

  if (!showAgentTab) {
    return (
      <WorkbenchConsole
        onOpenResource={onOpenResource}
        onOpenLocalResourceImport={onOpenLocalResourceImport}
        onFilesystemWrite={onFilesystemWrite}
        toolbar={toolbar}
      />
    )
  }

  return (
    <AgentPanel initialSessionId={sessionId} onSessionChange={onSessionChange}>
      {(conversation) => (
        <WorkbenchConsole
          conversation={conversation}
          mode={activePanel === 'agent' ? 'conversation' : 'command'}
          onModeChange={(mode) =>
            onPanelChange(mode === 'conversation' ? 'agent' : 'terminal')
          }
          onOpenResource={onOpenResource}
          onOpenLocalResourceImport={onOpenLocalResourceImport}
          onFilesystemWrite={onFilesystemWrite}
          toolbar={toolbar}
        />
      )}
    </AgentPanel>
  )
}

// Preserve the open menu and keyboard focus across file and task updates.
const ImportEntryContext = createContext<
  ((props: FileBrowserImportResourcesSlotProps) => ReactNode) | undefined
>(undefined)
function ImportEntry(props: FileBrowserImportResourcesSlotProps) {
  return useContext(ImportEntryContext)?.(props)
}

const FooterMetaContext = createContext<
  ((props: FileBrowserFooterMetaSlotProps) => ReactNode) | undefined
>(undefined)
function FooterEditorMeta(props: FileBrowserFooterMetaSlotProps) {
  return useContext(FooterMetaContext)?.(props)
}

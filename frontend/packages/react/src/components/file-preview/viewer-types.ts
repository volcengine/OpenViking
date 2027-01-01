export type FileViewerSourceMode = 'content' | 'reference';

export type FileSource =
  | {
      kind: 'file';
      file: File;
      name?: string;
      fileType?: string;
      mode?: FileViewerSourceMode;
    }
  | {
      kind: 'url';
      url: string;
      name?: string;
      fileType?: string;
      mode?: FileViewerSourceMode;
    }
  | {
      kind: 'bytes';
      bytes: ArrayBuffer | Uint8Array;
      name: string;
      fileType?: string;
      mode?: Extract<FileViewerSourceMode, 'content'>;
    };

export interface FileViewerResource {
  key: string;
  source: FileSource;
}

export type DownloadReason =
  | 'preview-cancelled'
  | 'preview-timeout'
  | 'corrupt-or-unsupported-cad'
  | 'cad-worker-unavailable'
  | 'cad-security-limit'
  | 'cad-timeout'
  | 'cad-no-drawable-content'
  | 'missing-cad-resource'
  | 'unsupported'
  | 'oversized'
  | 'network-unavailable'
  | 'decode-failed'
  | 'render-failed'
  | 'media-load-failed'
  | 'media-error'
  | 'encrypted-pdf'
  | 'permission-denied'
  | 'pdf-password-protected'
  | 'pdf-permission-restricted'
  | 'corrupt-or-unsupported-pdf'
  | 'corrupt-or-unsupported-spreadsheet'
  | 'encrypted-spreadsheet'
  | 'spreadsheet-security-limit'
  | 'corrupt-or-unsupported-docx'
  | 'encrypted-docx'
  | 'docx-security-limit'
  | 'corrupt-or-unsupported-pptx'
  | 'encrypted-pptx'
  | 'pptx-security-limit'
  | 'missing-3d-resource'
  | 'corrupt-or-unsupported-3d'
  | '3d-security-limit'
  | '3d-worker-unavailable'
  | 'webgl-unavailable';

export interface FilePreviewDownloadFallbackSlotProps {
  description?: string;
  reason: DownloadReason;
  fileName?: string;
  fileType?: string;
  fileSize?: number;
  onRetry?: () => void;
  onDownload: () => void;
}

export interface FilePreviewConfirmFallbackSlotProps {
  admission: {
    mode: 'confirm';
    description?: string;
    reason: DownloadReason;
  };
  fileName?: string;
  onCancel: () => void;
  onConfirm: () => void;
}

export interface ViewerPageState {
  current: number;
  total: number;
}

export interface ViewerSearchState {
  current: number;
  partial?: boolean;
  status?: 'idle' | 'searching' | 'ready' | 'unavailable';
  total: number;
}

export interface ViewerSelectionToolState {
  active: boolean;
  enabled: boolean;
  label?: string;
}

export interface ViewerZoomState {
  fit?: 'container' | 'width' | 'none';
  max?: number;
  min?: number;
  value: number;
}

export interface ViewerHandle {
  page?: {
    getState?: () => ViewerPageState;
    goTo: (page: number) => void;
    next: () => void;
    prev: () => void;
  };
  search?: {
    clear: () => void;
    getState?: () => ViewerSearchState;
    next: () => void;
    prev: () => void;
    query: (value: string) => void;
  };
  selectionTool?: {
    getState?: () => ViewerSelectionToolState;
    setActive: (active: boolean) => void;
    toggle: () => void;
  };
  zoom?: {
    fitContainer?: () => void;
    fitWidth?: () => void;
    getState?: () => ViewerZoomState;
    reset: () => void;
    zoomTo?: (scale: number) => void;
    zoomIn: () => void;
    zoomOut: () => void;
  };
}

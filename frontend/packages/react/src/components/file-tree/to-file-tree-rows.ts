import type { FileTreeEntryRow } from './types.js';

/** A static tree keyed by unique URIs. An empty children array is an empty directory. */
export interface FileTreeNode {
  /** 唯一的完整 URI，同时作为行 ID。Unique URI used as the row ID. */
  uri: string;
  /** 省略时取 URI 末段。Defaults to the last segment. */
  name?: string;
  /** 文件省略，空目录传 []。Omit for a file or pass [] for an empty directory. */
  children?: readonly FileTreeNode[];
}

/** Static data only. Lazy and paginated trees use the full row contract. */
export function toFileTreeRows(
  nodes: readonly FileTreeNode[],
  expandedUris?: ReadonlySet<string>,
): FileTreeEntryRow[] {
  const rows: FileTreeEntryRow[] = [];
  function visit(node: FileTreeNode, depth: number) {
    const { uri, children } = node;
    const hasChildren = Boolean(children?.length);
    const expanded = hasChildren && (expandedUris?.has(uri) ?? true);
    rows.push({
      id: uri,
      uri,
      name: node.name ?? (uri.split('/').filter(Boolean).pop() || uri),
      kind: 'entry',
      type: children ? 'directory' : 'file',
      depth,
      hasChildren,
      expanded,
    });
    if (expanded) children?.forEach((child) => visit(child, depth + 1));
  }
  nodes.forEach((node) => visit(node, 0));
  return rows;
}

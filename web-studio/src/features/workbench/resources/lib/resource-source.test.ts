import { describe, expect, it } from 'vitest'

import { detectRemoteResourceKind } from '#/features/workbench/resources/lib/resource-source'

describe('detectRemoteResourceKind', () => {
  it.each([
    ['https://example.feishu.cn/docx/doxcn123', 'feishu'],
    ['https://open.larksuite.com/wiki/wikcn123', 'feishu'],
    [
      'https://ncn3ibpndsgh.feishu.cn/drive/folder/DkUN123?from=space_personal_filelist',
      'feishu',
    ],
    ['https://open.larksuite.com/drive/folder/folder-token', 'feishu'],
    ['https://example.feishu.cn/file/file-token', 'feishu'],
    ['https://example.feishu.cn/slides/slides-token', 'feishu'],
    ['https://example.feishu.cn/docs/doc-token', 'feishu'],
    ['https://example.feishu.cn/mindnote/mindnote-token', 'feishu'],
    ['https://example.feishu.cn/drive/file/file-token', 'webPage'],
    ['https://example.feishu.cn/drive/folder/', 'webPage'],
    ['https://feishu.cn.evil.example/drive/folder/token', 'webPage'],
    ['https://github.com/volcengine/OpenViking', 'git'],
    ['https://github.com/org/repo.git', 'git'],
    ['https://github.com/org/repo/tree/main/', 'git'],
    ['https://github.com/org/repo/commit/aBc1234', 'git'],
    ['https://github.com/org/repo/tree/main/src', 'webPage'],
    ['https://github.com/org/repo/tree/', 'webPage'],
    ['https://github.com/org/repo/commit/not-a-sha', 'webPage'],
    ['https://github.com/org/repo/commit/abc1234/checks', 'webPage'],
    ['https://github.com/org/repo/blob/main/config.git', 'webPage'],
    ['https://github.com/org/repo/tree/main/config.git', 'webPage'],
    ['https://github.com/org/.git', 'webPage'],
    ['git@github.com:volcengine/OpenViking.git', 'git'],
    ['https://gitlab.com/group/repo.git', 'git'],
    ['https://git.example.com/group/repo.git', 'git'],
    ['https://dev.azure.com/org/project/_git/repo', 'git'],
    ['https://example.com/sitemap.xml', 'webFeed'],
    ['https://example.com/feed.atom', 'webFeed'],
    ['https://example.com/guide.pdf', 'remoteFile'],
    ['https://example.com/docs/getting-started', 'webPage'],
    ['tos://bucket/docs', 'tos'],
    ['custom://workspace/source', 'unknown'],
    ['', 'unknown'],
  ] as const)('detects %s as %s', (source, expected) => {
    expect(detectRemoteResourceKind(source)).toBe(expected)
  })

  it('does not classify a GitHub blob URL as a repository', () => {
    expect(
      detectRemoteResourceKind(
        'https://github.com/volcengine/OpenViking/blob/main/README.md',
      ),
    ).toBe('remoteFile')
  })

  it('does not classify an Azure DevOps file browser URL as a repository', () => {
    expect(
      detectRemoteResourceKind(
        'https://dev.azure.com/org/project/_git/repo?path=/README.md',
      ),
    ).toBe('webPage')
  })
})

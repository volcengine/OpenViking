export type RemoteResourceKind =
  'unknown' | 'feishu' | 'git' | 'webFeed' | 'webPage' | 'remoteFile' | 'tos'

export type RemoteResourceTypeSelection =
  'auto' | Exclude<RemoteResourceKind, 'unknown' | 'webFeed'>

const FEISHU_HOST_SUFFIXES = ['feishu.cn', 'larksuite.com', 'larkoffice.com']
const FEISHU_DOC_PATH_TYPES = [
  'doc',
  'docs',
  'docx',
  'wiki',
  'sheets',
  'base',
  'mindnote',
  'mindnotes',
  'slides',
]
const CODE_HOSTS = new Set([
  'gitlab.com',
  'bitbucket.org',
  'codeberg.org',
  'gitee.com',
  'gitcode.com',
  'atomgit.com',
  'git.sr.ht',
])
const AZURE_DEVOPS_HOSTS = new Set(['dev.azure.com'])
const REMOTE_FILE_EXTENSIONS = new Set([
  'pdf',
  'md',
  'markdown',
  'txt',
  'text',
  'html',
  'htm',
  'doc',
  'docx',
  'xls',
  'xlsx',
  'xlsm',
  'pptx',
  'epub',
  'zip',
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'svg',
  'mp3',
  'wav',
  'm4a',
  'flac',
  'mp4',
  'avi',
  'mov',
  'mkv',
  'webm',
])

function hasHostSuffix(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`)
}

function looksLikeFeishuUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  if (!FEISHU_HOST_SUFFIXES.some((suffix) => hasHostSuffix(host, suffix))) {
    return false
  }
  // Align with backend FeishuAccessor._is_feishu_url path rules.
  const segments = url.pathname.split('/').filter(Boolean)
  if (segments.length < 2) return false
  const [first, second] = segments
  if (first === 'file') return true
  if (first === 'drive' && second === 'folder' && segments.length >= 3) {
    return true
  }
  return FEISHU_DOC_PATH_TYPES.includes(first)
}

function looksLikeWebFeed(url: URL): boolean {
  const basename = url.pathname
    .toLowerCase()
    .replace(/\/$/, '')
    .split('/')
    .pop()
  if (!basename) return false
  return (
    (basename.startsWith('sitemap') && basename.endsWith('.xml')) ||
    ['feed', 'feed.xml', 'rss', 'rss.xml', 'atom', 'atom.xml'].includes(
      basename,
    ) ||
    basename.endsWith('.rss') ||
    basename.endsWith('.atom')
  )
}

function looksLikeRemoteFile(url: URL): boolean {
  const filename = url.pathname.toLowerCase().split('/').pop() ?? ''
  const extension = filename.includes('.')
    ? filename.slice(filename.lastIndexOf('.') + 1)
    : ''
  return REMOTE_FILE_EXTENSIONS.has(extension)
}

function looksLikeGitRepository(url: URL): boolean {
  if (['git:', 'ssh:'].includes(url.protocol)) return true
  if (!['http:', 'https:'].includes(url.protocol)) return false

  const parts = url.pathname.split('/').filter(Boolean)
  const host = url.hostname.toLowerCase()
  if (AZURE_DEVOPS_HOSTS.has(host)) {
    return (
      parts.length === 4 && parts[2] === '_git' && !url.searchParams.has('path')
    )
  }
  if (host === 'github.com') {
    // GitHub browse paths can end in .git without identifying a repository.
    if (parts[1] === '.git') return false
    if (parts.length === 2) return true
    if (parts.length !== 4) return false
    const [, , route, ref] = parts
    if (route === 'tree') return !ref.endsWith('.git')
    return route === 'commit' && /^[a-f0-9]{7,40}$/i.test(ref)
  }
  if (url.pathname.endsWith('.git')) return true
  if (!CODE_HOSTS.has(host) || parts.length < 2) return false
  return !['blob', 'raw', 'issues', 'pull', 'merge_requests'].some((segment) =>
    parts.includes(segment),
  )
}

export function detectRemoteResourceKind(
  rawSource: string,
): RemoteResourceKind {
  const source = rawSource.trim()
  if (!source) return 'unknown'
  if (source.startsWith('tos://')) return 'tos'
  if (/^git@[^:]+:.+/.test(source)) return 'git'

  let url: URL
  try {
    url = new URL(source)
  } catch {
    return 'unknown'
  }

  if (looksLikeFeishuUrl(url)) return 'feishu'
  if (looksLikeGitRepository(url)) return 'git'
  if (looksLikeWebFeed(url)) return 'webFeed'
  if (looksLikeRemoteFile(url)) return 'remoteFile'
  if (['http:', 'https:'].includes(url.protocol)) return 'webPage'
  return 'unknown'
}

export const TRON_PROJECT_ID = '7717986537966672170'
export const FALLBACK_VERSION = '1.0.47'
export const FALLBACK_BUILD_ID = '619557828'
export const TRON_BRANCHES = ['master', 'feat/ov-desktop'] as const
export const TRON_API_CN = 'https://tron.jiyunhudong.com/api/sdk/check_update'
export const TRON_API_SG = 'https://tron-sg.bytelemon.com/api/sdk/check_update'
export const CDN_CN = 'https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo'
export const CDN_SG = 'https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg'

export type DownloadSet = {
  version: string
  macArm64: string
  macX64: string
  winX64: string
  linuxX64AppImage: string
  linuxX64Deb: string
  linuxArm64AppImage: string
}

type TronUrlEntry = {
  region?: unknown
  baseURL?: unknown
  url?: unknown
  download_urls?: Record<string, unknown>
}

type TronPlatformManifest = {
  version?: unknown
  urls?: unknown
}

type TronCheckResponse = {
  err_code?: unknown
  data?: {
    manifest?: {
      darwin?: TronPlatformManifest
      win32?: TronPlatformManifest
      linux?: TronPlatformManifest
    }
  }
}

function asNonEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function isHttps(value: string): boolean {
  return /^https:\/\/\S+$/u.test(value)
}

export function makeFallbackDownloads(preferCn: boolean): DownloadSet {
  const base = `${preferCn ? CDN_CN : CDN_SG}/${TRON_PROJECT_ID}/${FALLBACK_BUILD_ID}/${FALLBACK_VERSION}`
  return {
    version: FALLBACK_VERSION,
    macArm64: `${base}/darwin-arm64/OpenViking-${FALLBACK_VERSION}-mac-arm64.dmg`,
    macX64: `${base}/darwin-x64/OpenViking-${FALLBACK_VERSION}-mac-x64.dmg`,
    winX64: `${base}/win32-x64/OpenViking-${FALLBACK_VERSION}-win-x64.exe`,
    linuxX64AppImage: `${base}/linux-x64/OpenViking-${FALLBACK_VERSION}-linux-x86_64.AppImage`,
    linuxX64Deb: `${base}/linux-x64/OpenViking-${FALLBACK_VERSION}-linux-amd64.deb`,
    linuxArm64AppImage: `${base}/linux-arm64/OpenViking-${FALLBACK_VERSION}-linux-arm64.AppImage`,
  }
}

function pickRegionEntry(manifest: TronPlatformManifest | undefined, preferRegion: 'cn' | 'sg'): TronUrlEntry | null {
  if (!manifest || !Array.isArray(manifest.urls)) return null
  const entries = manifest.urls.filter((item): item is TronUrlEntry => typeof item === 'object' && item !== null)
  if (!entries.length) return null
  return entries.find((entry) => entry.region === preferRegion) ?? entries[0]
}

function deriveLinuxDeb(entry: TronUrlEntry | null, version: string): string {
  const x64 = asNonEmpty(entry?.download_urls?.x64)
  if (x64 && isHttps(x64)) {
    if (x64.toLowerCase().endsWith('.deb')) return x64
    const idx = x64.lastIndexOf('/')
    if (idx > 0 && version) return `${x64.slice(0, idx)}/OpenViking-${version}-linux-amd64.deb`
  }
  const base = asNonEmpty(entry?.baseURL) || asNonEmpty(entry?.url)
  if (base && isHttps(base) && version) {
    return `${base.replace(/\/+$/u, '')}/${version}/linux-x64/OpenViking-${version}-linux-amd64.deb`
  }
  return ''
}

export function parseTronDesktopManifest(payload: unknown, preferRegion: 'cn' | 'sg'): DownloadSet | null {
  if (!payload || typeof payload !== 'object') return null
  const res = payload as TronCheckResponse
  if (res.err_code !== 0 || !res.data?.manifest) return null
  const { darwin, win32, linux } = res.data.manifest
  const version = asNonEmpty(darwin?.version) || asNonEmpty(win32?.version) || asNonEmpty(linux?.version)
  if (!version) return null

  const darwinEntry = pickRegionEntry(darwin, preferRegion)
  const winEntry = pickRegionEntry(win32, preferRegion)
  const linuxEntry = pickRegionEntry(linux, preferRegion)

  const macArm64 = asNonEmpty(darwinEntry?.download_urls?.arm64)
  const macX64 = asNonEmpty(darwinEntry?.download_urls?.x64)
  const winX64 = asNonEmpty(winEntry?.download_urls?.x64)
  const linuxX64AppImage = asNonEmpty(linuxEntry?.download_urls?.x64)
  const linuxArm64AppImage = asNonEmpty(linuxEntry?.download_urls?.arm64)
  const linuxX64Deb = deriveLinuxDeb(linuxEntry, version)

  // Reject partial/incomplete manifests so a single missing platform artifact
  // (for example linux arm64) never overwrites a working 6-link fallback.
  if (
    !isHttps(macArm64) ||
    !isHttps(macX64) ||
    !isHttps(winX64) ||
    !isHttps(linuxX64AppImage) ||
    !isHttps(linuxX64Deb) ||
    !isHttps(linuxArm64AppImage)
  ) {
    return null
  }

  return {
    version,
    macArm64,
    macX64,
    winX64,
    linuxX64AppImage,
    linuxX64Deb,
    linuxArm64AppImage,
  }
}

export async function resolveLatestDesktopDownloads(options: {
  preferCn: boolean
  fetchImpl?: typeof globalThis.fetch
  timeoutMs?: number
}): Promise<DownloadSet> {
  const { preferCn, fetchImpl = globalThis.fetch, timeoutMs = 5000 } = options
  const preferRegion: 'cn' | 'sg' = preferCn ? 'cn' : 'sg'
  const apis = preferCn ? [TRON_API_CN, TRON_API_SG] : [TRON_API_SG, TRON_API_CN]

  for (const api of apis) {
    for (const branch of TRON_BRANCHES) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const url = `${api}?pid=${TRON_PROJECT_ID}&branch=${encodeURIComponent(branch)}&buildId=&uid=`
        const res = await fetchImpl(url, {
          credentials: 'omit',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        })
        if (!res.ok) continue
        const parsed = parseTronDesktopManifest(await res.json(), preferRegion)
        if (parsed) return parsed
      } catch {
        // Fall through to next branch or fallback host.
      } finally {
        clearTimeout(timer)
      }
    }
  }

  return makeFallbackDownloads(preferCn)
}

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useData } from 'vitepress'

const TRON_PROJECT_ID = '7717986537966672170'
const FALLBACK_VERSION = '1.0.47'
const FALLBACK_BUILD_ID = '619557828'
const TRON_BRANCHES = ['master', 'feat/ov-desktop'] as const
const TRON_API_CN = 'https://tron.jiyunhudong.com/api/sdk/check_update'
const TRON_API_SG = 'https://tron-sg.bytelemon.com/api/sdk/check_update'
const CDN_CN = 'https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo'
const CDN_SG = 'https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg'

type DownloadSet = {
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

const { lang } = useData()
const zh = computed(() => lang.value.startsWith('zh'))

function asNonEmpty(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function isHttps(value: string): boolean {
  return /^https:\/\/\S+$/u.test(value)
}

function makeFallback(preferCn: boolean): DownloadSet {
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
  return entries.find((e) => e.region === preferRegion) ?? entries[0]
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

function parseManifest(payload: unknown, preferRegion: 'cn' | 'sg'): DownloadSet | null {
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

  if (!isHttps(macArm64) || !isHttps(macX64) || !isHttps(winX64) || !isHttps(linuxX64AppImage)) {
    return null
  }
  return {
    version,
    macArm64,
    macX64,
    winX64,
    linuxX64AppImage,
    linuxX64Deb: isHttps(linuxX64Deb) ? linuxX64Deb : '',
    linuxArm64AppImage: isHttps(linuxArm64AppImage) ? linuxArm64AppImage : '',
  }
}

const downloads = ref<DownloadSet>(makeFallback(zh.value))

async function fetchLatest(preferCn: boolean) {
  const preferRegion: 'cn' | 'sg' = preferCn ? 'cn' : 'sg'
  const apis = preferCn ? [TRON_API_CN, TRON_API_SG] : [TRON_API_SG, TRON_API_CN]

  for (const api of apis) {
    for (const branch of TRON_BRANCHES) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 5000)
      try {
        const url = `${api}?pid=${TRON_PROJECT_ID}&branch=${encodeURIComponent(branch)}&buildId=&uid=`
        const res = await fetch(url, {
          credentials: 'omit',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        })
        if (!res.ok) continue
        const parsed = parseManifest(await res.json(), preferRegion)
        if (parsed) {
          downloads.value = parsed
          return
        }
      } catch {
        // Fall through to next branch or fallback host.
      } finally {
        clearTimeout(timer)
      }
    }
  }
}

onMounted(() => {
  const isNetHost = window.location.hostname.endsWith('.net')
  const preferCn = isNetHost || zh.value
  downloads.value = makeFallback(preferCn)
  void fetchLatest(preferCn)
})
</script>

<template>
  <div class="ov-desktop-downloads">
    <p class="ov-desktop-downloads__version">
      {{ zh ? `当前最新版本：v${downloads.version}` : `Latest version: v${downloads.version}` }}
    </p>
    <table>
      <thead>
        <tr>
          <th>{{ zh ? '平台' : 'Platform' }}</th>
          <th>{{ zh ? '架构' : 'Architecture' }}</th>
          <th>{{ zh ? '下载' : 'Download' }}</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td>macOS</td>
          <td>{{ zh ? 'Apple Silicon（arm64）' : 'Apple Silicon (arm64)' }}</td>
          <td>
            <a :href="downloads.macArm64" rel="noopener noreferrer">
              {{ zh ? '下载 DMG' : 'Download DMG' }}
            </a>
          </td>
        </tr>
        <tr>
          <td>macOS</td>
          <td>{{ zh ? 'Intel（x64）' : 'Intel (x64)' }}</td>
          <td>
            <a :href="downloads.macX64" rel="noopener noreferrer">
              {{ zh ? '下载 DMG' : 'Download DMG' }}
            </a>
          </td>
        </tr>
        <tr>
          <td>Windows</td>
          <td>x64</td>
          <td>
            <a :href="downloads.winX64" rel="noopener noreferrer">
              {{ zh ? '下载安装程序（.exe）' : 'Download installer (.exe)' }}
            </a>
          </td>
        </tr>
        <tr>
          <td>Linux</td>
          <td>x64</td>
          <td>
            <a :href="downloads.linuxX64AppImage" rel="noopener noreferrer">
              {{ zh ? '下载 AppImage' : 'Download AppImage' }}
            </a>
            <template v-if="downloads.linuxX64Deb">
              <span> · </span>
              <a :href="downloads.linuxX64Deb" rel="noopener noreferrer">
                {{ zh ? '下载 .deb' : 'Download .deb' }}
              </a>
            </template>
          </td>
        </tr>
        <tr v-if="downloads.linuxArm64AppImage">
          <td>Linux</td>
          <td>arm64</td>
          <td>
            <a :href="downloads.linuxArm64AppImage" rel="noopener noreferrer">
              {{ zh ? '下载 AppImage' : 'Download AppImage' }}
            </a>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.ov-desktop-downloads__version {
  margin: 0 0 12px;
  font-size: 0.9rem;
  color: var(--vp-c-text-2);
}
</style>

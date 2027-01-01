<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useData } from 'vitepress'
import {
  makeFallbackDownloads,
  resolveLatestDesktopDownloads,
  type DownloadSet,
} from '../desktop-downloads'

const { lang } = useData()
const zh = computed(() => lang.value.startsWith('zh'))
const downloads = ref<DownloadSet>(makeFallbackDownloads(zh.value))

onMounted(async () => {
  const isNetHost = window.location.hostname.endsWith('.net')
  const preferCn = isNetHost || zh.value
  downloads.value = makeFallbackDownloads(preferCn)
  downloads.value = await resolveLatestDesktopDownloads({ preferCn })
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
            <span> · </span>
            <a :href="downloads.linuxX64Deb" rel="noopener noreferrer">
              {{ zh ? '下载 .deb' : 'Download .deb' }}
            </a>
          </td>
        </tr>
        <tr>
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

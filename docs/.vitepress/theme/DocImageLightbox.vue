<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { useData, useRoute } from 'vitepress'
import {
  MAX_ZOOM,
  MIN_ZOOM,
  clampScale,
  isZoomableImageDescriptor,
  lightboxLabels,
  stepScale,
  toggleZoomScale
} from './doc-image-lightbox'

const route = useRoute()
const { lang } = useData()

const open = ref(false)
const src = ref('')
const alt = ref('')
const scale = ref(1)
const panX = ref(0)
const panY = ref(0)
const dragging = ref(false)
const baseWidth = ref(0)
const baseHeight = ref(0)
const closeButton = ref<HTMLButtonElement | null>(null)

const labels = computed(() => lightboxLabels(lang.value || 'en-US'))
const scalePercent = computed(() => `${Math.round(scale.value * 100)}%`)

let observer: MutationObserver | undefined
let frame = 0
let dragStartX = 0
let dragStartY = 0
let dragOriginX = 0
let dragOriginY = 0
let didDrag = false
let previousOverflow = ''
let triggerElement: HTMLElement | null = null

function describeImage(img: HTMLImageElement) {
  const rect = img.getBoundingClientRect()
  return {
    insideLink: Boolean(img.closest('a')),
    hasNoZoom: img.hasAttribute('data-no-zoom') || img.classList.contains('no-zoom'),
    src: img.currentSrc || img.getAttribute('src') || '',
    width: rect.width || img.naturalWidth || img.width || 0,
    height: rect.height || img.naturalHeight || img.height || 0
  }
}

function markZoomableImages() {
  const doc = document.querySelector('.vp-doc')
  if (!doc) return
  const hint = labels.value.clickHint
  for (const img of doc.querySelectorAll<HTMLImageElement>('img')) {
    const ok = isZoomableImageDescriptor(describeImage(img))
    if (ok) {
      img.setAttribute('data-ov-zoomable', 'true')
      if (!img.hasAttribute('title') || img.dataset.ovAutoTitle === 'true') {
        img.setAttribute('title', hint)
        img.dataset.ovAutoTitle = 'true'
      }
    } else {
      img.removeAttribute('data-ov-zoomable')
      if (img.dataset.ovAutoTitle === 'true') {
        img.removeAttribute('title')
        delete img.dataset.ovAutoTitle
      }
    }
  }
}

function scheduleMark() {
  window.cancelAnimationFrame(frame)
  frame = window.requestAnimationFrame(markZoomableImages)
}

function computeFitSize(naturalW: number, naturalH: number) {
  const maxW = Math.min(window.innerWidth * 0.92, 1600)
  const maxH = window.innerHeight * 0.8
  if (!naturalW || !naturalH) {
    baseWidth.value = Math.round(maxW)
    baseHeight.value = 0
    return
  }
  const ratio = Math.min(maxW / naturalW, maxH / naturalH, 1.35)
  baseWidth.value = Math.round(naturalW * ratio)
  baseHeight.value = Math.round(naturalH * ratio)
}

function openImage(img: HTMLImageElement) {
  const info = describeImage(img)
  if (!isZoomableImageDescriptor(info)) return
  triggerElement = img
  src.value = info.src
  alt.value = (img.getAttribute('alt') || '').trim()
  scale.value = 1
  panX.value = 0
  panY.value = 0
  dragging.value = false
  computeFitSize(img.naturalWidth || img.width, img.naturalHeight || img.height)
  previousOverflow = document.documentElement.style.overflow
  document.documentElement.style.overflow = 'hidden'
  open.value = true
  void nextTick(() => closeButton.value?.focus())
}

function close() {
  if (!open.value) return
  open.value = false
  dragging.value = false
  document.documentElement.style.overflow = previousOverflow
  previousOverflow = ''
  triggerElement?.focus?.()
  triggerElement = null
}

function resetView() {
  scale.value = 1
  panX.value = 0
  panY.value = 0
}

function setScale(next: number) {
  const clamped = clampScale(next)
  scale.value = clamped
  if (clamped <= 1) {
    panX.value = 0
    panY.value = 0
  }
}

function zoomIn() {
  setScale(stepScale(scale.value, 'in'))
}

function zoomOut() {
  setScale(stepScale(scale.value, 'out'))
}

function onImageLoad(event: Event) {
  const img = event.target as HTMLImageElement | null
  if (!img) return
  if (!baseWidth.value || !baseHeight.value) {
    computeFitSize(img.naturalWidth || img.width, img.naturalHeight || img.height)
  }
}

function onDocumentClick(event: MouseEvent) {
  if (open.value || event.defaultPrevented || event.button !== 0) return
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
  const target = event.target
  if (!(target instanceof HTMLImageElement)) return
  if (!target.closest('.vp-doc')) return
  if (!isZoomableImageDescriptor(describeImage(target))) return
  event.preventDefault()
  openImage(target)
}

function onKeydown(event: KeyboardEvent) {
  if (!open.value) return
  if (event.key === 'Escape') {
    event.preventDefault()
    close()
  } else if (event.key === '+' || event.key === '=') {
    event.preventDefault()
    zoomIn()
  } else if (event.key === '-' || event.key === '_') {
    event.preventDefault()
    zoomOut()
  } else if (event.key === '0') {
    event.preventDefault()
    resetView()
  }
}

function onWheel(event: WheelEvent) {
  if (!open.value) return
  event.preventDefault()
  const direction = event.deltaY < 0 ? 'in' : 'out'
  setScale(stepScale(scale.value, direction))
}

function onImageDblClick() {
  setScale(toggleZoomScale(scale.value))
}

function onPointerDown(event: PointerEvent) {
  if (scale.value <= 1 || event.button !== 0) return
  dragging.value = true
  didDrag = false
  dragStartX = event.clientX
  dragStartY = event.clientY
  dragOriginX = panX.value
  dragOriginY = panY.value
  ;(event.currentTarget as HTMLElement | null)?.setPointerCapture?.(event.pointerId)
}

function onPointerMove(event: PointerEvent) {
  if (!dragging.value) return
  const dx = event.clientX - dragStartX
  const dy = event.clientY - dragStartY
  if (Math.abs(dx) > 3 || Math.abs(dy) > 3) didDrag = true
  panX.value = dragOriginX + dx
  panY.value = dragOriginY + dy
}

function onPointerUp(event: PointerEvent) {
  if (!dragging.value) return
  dragging.value = false
  ;(event.currentTarget as HTMLElement | null)?.releasePointerCapture?.(event.pointerId)
}

function onStageClick(event: MouseEvent) {
  if (didDrag) {
    didDrag = false
    return
  }
  if (event.target === event.currentTarget) close()
}

const imageStyle = computed(() => {
  const style: Record<string, string> = {
    transform: `translate3d(${panX.value}px, ${panY.value}px, 0)`
  }
  if (baseWidth.value > 0) {
    style.width = `${Math.round(baseWidth.value * scale.value)}px`
    style.maxWidth = 'none'
    style.maxHeight = 'none'
    style.height = 'auto'
  } else {
    style.transform = `translate3d(${panX.value}px, ${panY.value}px, 0) scale(${scale.value})`
  }
  return style
})

watch(() => route.path, async () => {
  close()
  await nextTick()
  scheduleMark()
})

watch(() => lang.value, () => {
  scheduleMark()
})

onMounted(() => {
  scheduleMark()
  document.addEventListener('click', onDocumentClick)
  window.addEventListener('keydown', onKeydown)
  window.addEventListener('load', scheduleMark, true)
  observer = new MutationObserver(scheduleMark)
  const content = document.querySelector('.VPContent')
  if (content) observer.observe(content, { childList: true, subtree: true })
})

onUnmounted(() => {
  close()
  window.cancelAnimationFrame(frame)
  document.removeEventListener('click', onDocumentClick)
  window.removeEventListener('keydown', onKeydown)
  window.removeEventListener('load', scheduleMark, true)
  observer?.disconnect()
})
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="ov-lightbox"
      role="dialog"
      aria-modal="true"
      :aria-label="labels.dialogLabel"
    >
      <div class="ov-lightbox__toolbar" role="toolbar" :aria-label="labels.dialogLabel">
        <button
          type="button"
          class="ov-lightbox__btn"
          :disabled="scale <= MIN_ZOOM"
          :title="labels.zoomOut"
          :aria-label="labels.zoomOut"
          @click="zoomOut"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 12h14" /></svg>
        </button>
        <button
          type="button"
          class="ov-lightbox__btn ov-lightbox__scale"
          :title="labels.resetZoom"
          :aria-label="labels.resetZoom"
          @click="resetView"
        >
          {{ scalePercent }}
        </button>
        <button
          type="button"
          class="ov-lightbox__btn"
          :disabled="scale >= MAX_ZOOM"
          :title="labels.zoomIn"
          :aria-label="labels.zoomIn"
          @click="zoomIn"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14" /></svg>
        </button>
        <span class="ov-lightbox__divider" aria-hidden="true" />
        <a
          class="ov-lightbox__btn"
          :href="src"
          target="_blank"
          rel="noopener noreferrer"
          :title="labels.openOriginal"
          :aria-label="labels.openOriginal"
        >
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3h7v7M10 14 21 3M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5" /></svg>
        </a>
        <button
          ref="closeButton"
          type="button"
          class="ov-lightbox__btn ov-lightbox__close"
          :title="labels.close"
          :aria-label="labels.close"
          @click="close"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12" /></svg>
        </button>
      </div>

      <div
        class="ov-lightbox__stage"
        :class="{ 'is-zoomed': scale > 1, 'is-dragging': dragging }"
        @click="onStageClick"
        @wheel.prevent="onWheel"
      >
        <img
          :src="src"
          :alt="alt"
          class="ov-lightbox__image"
          :style="imageStyle"
          draggable="false"
          @load="onImageLoad"
          @dblclick.stop="onImageDblClick"
          @pointerdown="onPointerDown"
          @pointermove="onPointerMove"
          @pointerup="onPointerUp"
          @pointercancel="onPointerUp"
        >
      </div>

      <div class="ov-lightbox__footer" :class="{ 'is-zoomed': scale > 1.15 }">
        <p v-if="alt" class="ov-lightbox__caption" tabindex="0" @click.stop @wheel.stop>{{ alt }}</p>
        <p class="ov-lightbox__hint">{{ labels.shortcutHint }}</p>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.ov-lightbox {
  position: fixed;
  inset: 0;
  z-index: 200;
  display: flex;
  flex-direction: column;
  background: rgba(12, 16, 22, 0.86);
  -webkit-backdrop-filter: blur(8px);
  backdrop-filter: blur(8px);
  animation: ov-lightbox-fade 0.16s ease-out;
}

@keyframes ov-lightbox-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}

.ov-lightbox__toolbar {
  position: fixed;
  top: 16px;
  right: 20px;
  z-index: 202;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 5px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  border-radius: 10px;
  background: rgba(24, 28, 34, 0.88);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.35);
}

.ov-lightbox__btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 34px;
  height: 34px;
  padding: 0 8px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: #f2f4f6;
  font-family: var(--vp-font-family-mono);
  font-size: 12.5px;
  font-weight: 500;
  text-decoration: none;
  cursor: pointer;
  transition: background-color 0.15s ease, opacity 0.15s ease;
}

.ov-lightbox__btn:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.14);
}

.ov-lightbox__btn:focus-visible {
  outline: 2px solid #5eead4;
  outline-offset: 1px;
}

.ov-lightbox__btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.ov-lightbox__scale {
  min-width: 54px;
}

.ov-lightbox__divider {
  width: 1px;
  height: 18px;
  margin: 0 2px;
  background: rgba(255, 255, 255, 0.18);
}

.ov-lightbox__stage {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  padding: 64px 24px 108px;
  cursor: zoom-out;
  user-select: none;
  -webkit-user-select: none;
}

.ov-lightbox__stage.is-zoomed {
  cursor: grab;
}

.ov-lightbox__stage.is-dragging {
  cursor: grabbing;
}

.ov-lightbox__image {
  display: block;
  flex-shrink: 0;
  border-radius: 12px;
  background: #ffffff;
  box-shadow: 0 20px 60px rgba(0, 0, 0, 0.45);
  cursor: zoom-in;
  touch-action: none;
  transition: width 0.12s ease-out;
}

.ov-lightbox__stage.is-zoomed .ov-lightbox__image {
  cursor: grab;
}

.ov-lightbox__stage.is-dragging .ov-lightbox__image {
  cursor: grabbing;
  transition: none;
}

.ov-lightbox__footer {
  position: fixed;
  left: 20px;
  right: 20px;
  bottom: 14px;
  z-index: 202;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  pointer-events: none;
  transition: opacity 0.16s ease;
}

.ov-lightbox__footer.is-zoomed {
  opacity: 0;
}

.ov-lightbox__footer.is-zoomed .ov-lightbox__caption {
  pointer-events: none;
}

.ov-lightbox__caption {
  box-sizing: border-box;
  width: fit-content;
  max-width: min(920px, 92vw);
  max-height: min(5.4em, 15vh);
  margin: 0;
  padding: 8px 14px;
  border-radius: 8px;
  background: rgba(20, 24, 30, 0.84);
  color: #e9ece7;
  font-size: 13px;
  line-height: 1.5;
  text-align: left;
  overflow-y: auto;
  overscroll-behavior: contain;
  pointer-events: auto;
  cursor: default;
  user-select: text;
  -webkit-user-select: text;
  scrollbar-width: thin;
  scrollbar-color: rgba(255, 255, 255, 0.36) transparent;
}

.ov-lightbox__caption::-webkit-scrollbar {
  width: 6px;
}

.ov-lightbox__caption::-webkit-scrollbar-thumb {
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.36);
}

.ov-lightbox__caption::-webkit-scrollbar-track {
  background: transparent;
}

.ov-lightbox__hint {
  margin: 0;
  color: rgba(233, 236, 231, 0.65);
  font-size: 12px;
  line-height: 1.4;
}

@media (max-width: 640px) {
  .ov-lightbox__toolbar {
    top: 10px;
    right: 10px;
  }
  .ov-lightbox__stage {
    padding: 58px 10px 76px;
  }
  .ov-lightbox__hint {
    display: none;
  }
}
</style>

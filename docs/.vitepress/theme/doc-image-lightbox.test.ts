import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DOUBLE_CLICK_ZOOM,
  MAX_ZOOM,
  MIN_ZOOM,
  clampScale,
  isZoomableImageDescriptor,
  lightboxLabels,
  stepScale,
  toggleZoomScale
} from './doc-image-lightbox.ts'

test('clamps and steps image lightbox zoom within bounds', () => {
  assert.equal(clampScale(0.1), MIN_ZOOM)
  assert.equal(clampScale(9), MAX_ZOOM)
  assert.equal(clampScale(Number.NaN), 1)
  assert.equal(stepScale(1, 'in'), 1.25)
  assert.equal(stepScale(1, 'out'), 0.75)
  assert.equal(stepScale(MAX_ZOOM, 'in'), MAX_ZOOM)
  assert.equal(stepScale(MIN_ZOOM, 'out'), MIN_ZOOM)
})

test('double-click toggles cleanly between fit and zoomed view', () => {
  assert.equal(toggleZoomScale(1), DOUBLE_CLICK_ZOOM)
  assert.equal(toggleZoomScale(DOUBLE_CLICK_ZOOM), 1)
  assert.equal(toggleZoomScale(2.5), 1)
})

test('filters out linked, opt-out, empty, and tiny icon images', () => {
  const base = {
    insideLink: false,
    hasNoZoom: false,
    src: '/superagent/01-overall-architecture.zh.svg',
    width: 720,
    height: 418
  }
  assert.equal(isZoomableImageDescriptor(base), true)
  assert.equal(isZoomableImageDescriptor({ ...base, insideLink: true }), false)
  assert.equal(isZoomableImageDescriptor({ ...base, hasNoZoom: true }), false)
  assert.equal(isZoomableImageDescriptor({ ...base, src: '   ' }), false)
  assert.equal(isZoomableImageDescriptor({ ...base, width: 32, height: 32 }), false)
  assert.equal(isZoomableImageDescriptor({ ...base, width: 120, height: 20 }), false)
})

test('returns localized lightbox labels for Chinese and English', () => {
  assert.equal(lightboxLabels('zh-CN').clickHint, '点击查看大图')
  assert.equal(lightboxLabels('en-US').clickHint, 'Click to view full size')
})

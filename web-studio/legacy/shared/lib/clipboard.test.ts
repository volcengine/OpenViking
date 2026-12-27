// @vitest-environment jsdom
import { copyTextToClipboard } from '#/shared/lib/clipboard'
import { copyTextToClipboard as legacyCopy } from '#legacy/shared/lib/clipboard'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

describe.each([
  ['Studio', copyTextToClipboard],
  ['Legacy Studio', legacyCopy],
] as const)('%s clipboard fallback', (_, copy) => {
  beforeEach(() => {
    vi.stubGlobal('navigator', { clipboard: undefined })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    Reflect.deleteProperty(document, 'execCommand')
  })

  it('cleans up the temporary textarea after copying', async () => {
    document.execCommand = vi.fn(() => true)
    await copy('example')
    expect(document.execCommand).toHaveBeenCalledWith('copy')
    expect(document.querySelector('textarea')).toBeNull()
  })

  it('does not remove a textarea moved by a synchronous copy handler', async () => {
    const other = document.createDocumentFragment()
    document.execCommand = () => {
      other.append(document.querySelector('textarea')!)
      return true
    }
    await copy('example')
    expect(other.querySelector('textarea')?.value).toBe('example')
  })

  it('preserves a copy error when the textarea is already detached', async () => {
    const failure = new Error('copy failed')
    document.execCommand = () => {
      document.querySelector('textarea')!.remove()
      throw failure
    }
    await expect(copy('example')).rejects.toBe(failure)
  })
})

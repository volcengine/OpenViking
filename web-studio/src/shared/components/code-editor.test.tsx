// @vitest-environment jsdom
import i18n from '#/i18n'
import { CodeEditor } from '#/shared/components/code-editor'
import type { CodeEditorHandle } from '#/shared/components/code-editor'
import { undo, undoDepth } from '@codemirror/commands'
import { gotoLine, openSearchPanel } from '@codemirror/search'
import { EditorView } from '@codemirror/view'
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react'
import { createRef } from 'react'
import { useTranslation } from 'react-i18next'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// jsdom has no layout engine; CodeMirror still schedules range measurements.
beforeEach(() => {
  Object.defineProperty(Range.prototype, 'getClientRects', {
    configurable: true,
    value: () => [],
  })
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => new DOMRect(),
  })
})

function LocalizedEditor() {
  const { t } = useTranslation('studio')
  return (
    <CodeEditor
      initialContent="alpha"
      filename="sample.txt"
      ariaLabel={t('codeEditor.find')}
      enableLanguageSupport={false}
    />
  )
}

afterEach(async () => {
  cleanup()
  await i18n.changeLanguage('en')
})

it('preserves CRLF across edits and undo, then adopts an external draft’s line endings', () => {
  const ref = createRef<CodeEditorHandle>()
  const onChange = vi.fn()
  const editor = (content: string) => (
    <CodeEditor
      ref={ref}
      initialContent={content}
      filename="sample.txt"
      enableLanguageSupport={false}
      onChange={onChange}
    />
  )
  const original = 'one\r\ntwo\r\n'
  const { container, rerender } = render(editor(original))
  const view = EditorView.findFromDOM(
    container.querySelector<HTMLElement>('.cm-editor')!,
  )!
  act(() => {
    view.dispatch({ changes: { from: 3, insert: '\nextra' } })
  })
  const draft = 'one\r\nextra\r\ntwo\r\n'
  expect(onChange).toHaveBeenCalledExactlyOnceWith(draft)
  expect(ref.current?.getContent()).toBe(draft)
  expect(view.state.doc.lines).toBe(4)
  rerender(editor(draft))
  act(() => {
    undo(view)
  })
  expect(onChange).toHaveBeenLastCalledWith(original)
  expect(ref.current?.getContent()).toBe(original)

  rerender(editor('one\ntwo\n'))
  expect(ref.current?.getContent()).toBe('one\ntwo\n')
  expect(onChange).toHaveBeenCalledTimes(2)

  act(() => {
    view.dispatch({ changes: { from: 0, to: 1 } })
  })
  expect(onChange).toHaveBeenLastCalledWith('ne\ntwo\n')
  rerender(editor('new\r\nfile\r\n'))
  act(() => {
    undo(view)
  })
  expect(ref.current?.getContent()).toBe('new\r\nfile\r\n')
})

it('switches the search panel language without losing editor content, selection or undo history', async () => {
  await i18n.changeLanguage('en')
  const { container } = render(<LocalizedEditor />)
  await waitFor(() =>
    expect(container.querySelector('.cm-editor')).not.toBeNull(),
  )
  const view = EditorView.findFromDOM(
    container.querySelector<HTMLElement>('.cm-editor')!,
  )!
  act(() => {
    view.dispatch({
      changes: { from: 5, insert: ' beta' },
      selection: { anchor: 10 },
    })
    openSearchPanel(view)
  })
  expect(screen.getByPlaceholderText('Find')).toBeTruthy()
  const history = undoDepth(view.state)
  await act(async () => {
    await i18n.changeLanguage('zh-CN')
  })
  expect(screen.getByPlaceholderText('查找')).toBeTruthy()
  expect(
    EditorView.findFromDOM(container.querySelector<HTMLElement>('.cm-editor')!),
  ).toBe(view)
  expect(view.state.doc.toString()).toBe('alpha beta')
  expect(view.state.selection.main.anchor).toBe(10)
  expect(undoDepth(view.state)).toBe(history)
  await act(async () => {
    await i18n.changeLanguage('en')
  })
  expect(screen.getByPlaceholderText('Find')).toBeTruthy()
})

it('localizes an open goto dialog while preserving the draft, selection and navigation', async () => {
  await i18n.changeLanguage('en')
  const { container } = render(
    <CodeEditor
      initialContent={'one\ntwo\nthree'}
      filename="sample.txt"
      enableLanguageSupport={false}
    />,
  )
  await waitFor(() =>
    expect(container.querySelector('.cm-editor')).not.toBeNull(),
  )
  const view = EditorView.findFromDOM(
    container.querySelector<HTMLElement>('.cm-editor')!,
  )!
  act(() => {
    gotoLine(view)
  })
  const input = screen.getByRole<HTMLInputElement>('textbox', {
    name: 'Go to line:',
  })
  fireEvent.change(input, { target: { value: '3' } })
  input.setSelectionRange(0, 1)
  await act(async () => {
    await i18n.changeLanguage('zh-CN')
  })
  const translated = screen.getByRole<HTMLInputElement>('textbox', {
    name: '跳转到行:',
  })
  expect(translated.value).toBe('3')
  expect(translated.selectionStart).toBe(0)
  expect(translated.selectionEnd).toBe(1)
  expect(screen.getByRole('button', { name: '跳转' })).toBeTruthy()
  await act(async () => {
    await i18n.changeLanguage('en')
  })
  expect(
    screen.getByRole<HTMLInputElement>('textbox', { name: 'Go to line:' })
      .value,
  ).toBe('3')
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'go' }))
  })
  expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(3)
  expect(screen.queryByRole('textbox', { name: 'Go to line:' })).toBeNull()
})

import { expect, test, type Page } from '@playwright/test'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { EditorWindow } from '../src/renderer/src/views/editor/editorBridge'
import { WritingServiceScheduler } from '../src/renderer/src/views/editor/writingServiceScheduler'

/**
 * Regressions from writer feedback on proofing underlines and Suggestion Mode.
 *
 * - Editing inside an underlined word moved the caret to the end of the word.
 * - Retyping the last letters of an underlined word carried the wavy underline
 *   onto the new text.
 * - Issue #120: after leaving Suggestion Mode, suggested insertions and
 *   deletions stayed marked and could not be cleared with the ordinary
 *   underline / strikethrough controls, nor accepted or rejected in place.
 */

async function load(page: Page, html: string): Promise<void> {
  await page.goto(pathToFileURL(resolve('src/renderer/public/editor/editor.html')).href)
  await page.evaluate(html => {
    const editor = window as unknown as EditorWindow
    editor.setWritingContext({ workspaceId: 'proofing', workspaceEpoch: 1, bookId: 'b', draftId: 'd' }, 'proofing')
    editor.setWritingProjection([{ bookId: 'b', draftId: 'd', chapterGuid: 'c', sceneId: 's', html, hash: '', revision: 0 }], null)
    editor.setWritingServiceScene('s')
    editor.focusEditor()
  }, html)
}

async function caretAt(page: Page, offset: number): Promise<void> {
  await page.evaluate(offset => (window as unknown as EditorWindow).restoreWritingSelection({
    anchor: { sceneId: 's', offset, affinity: 'after' }, focus: { sceneId: 's', offset, affinity: 'after' }
  }), offset)
}

async function selectRange(page: Page, start: number, end: number): Promise<void> {
  await page.evaluate(({ start, end }) => (window as unknown as EditorWindow).restoreWritingSelection({
    anchor: { sceneId: 's', offset: start, affinity: 'after' }, focus: { sceneId: 's', offset: end, affinity: 'after' }
  }), { start, end })
}

const caretOffset = (page: Page) => page.evaluate(() => (window as unknown as EditorWindow).getWritingSelection()?.focus.offset)
const sceneText = (page: Page) => page.locator('[data-writing-scene="s"]').innerText()
const sceneHtml = (page: Page) => page.evaluate(() => (window as unknown as EditorWindow).serializeWritingScene('s'))

async function flagWord(page: Page, offset: number, length: number): Promise<void> {
  await page.evaluate(({ offset, length }) => {
    const editor = window as unknown as EditorWindow
    editor.setGrammarCheckEnabled(true)
    editor.setGrammarIssues(JSON.stringify([{ offset, length, type: 'spelling', message: 'Possible spelling mistake', replacements: ['world'] }]))
  }, { offset, length })
  await expect(page.locator('.grammar-issue')).toHaveCount(1)
}

// The checker answers every edit a moment later; its result re-marks the word
// while the writer's caret is still inside it.
async function answerPendingCheck(page: Page, offset: number, length: number): Promise<void> {
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { NovalistEditorState: { pendingGrammarRequest: unknown } }).NovalistEditorState.pendingGrammarRequest !== null)).toBe(true)
  await page.evaluate(({ offset, length }) => {
    const state = (window as unknown as { NovalistEditorState: { pendingGrammarRequest: { id: number } } }).NovalistEditorState
    ;(window as unknown as EditorWindow).setGrammarIssues(JSON.stringify([
      { offset, length, type: 'spelling', message: 'Possible spelling mistake', replacements: ['world'] }
    ]), state.pendingGrammarRequest.id)
  }, { offset, length })
  await expect(page.locator('.grammar-issue')).toHaveCount(1)
}

// "Dit is een " is 11 characters, so the misspelled "wrold" spans 11..16.
const DUTCH = '<p>Dit is een wrold test.</p>'

for (const [key, word, offset] of [
  ['x', 'wrxold', 14],
  ['Backspace', 'wold', 12],
  ['Delete', 'wrld', 13]
] as const) {
  test(`scene revision cleanup keeps the caret inside the underlined word after ${key}`, async ({ page }) => {
    await load(page, DUTCH)
    await flagWord(page, 11, 5)
    await caretAt(page, 13)

    // Mirror WritingPaneController.startServices. The editor alone never
    // disposes a scene's highlights when capture advances its revision.
    let revision = 0
    const disposed: number[] = []
    const services = new WritingServiceScheduler({
      snapshot: sceneId => ({ sceneId, revision, contextKey: 'proofing' }),
      start: ({ sceneId, revision }) => ({
        dispose: async () => {
          await page.evaluate(id => {
            const editor = window as unknown as EditorWindow
            const root = editor.getWritingSceneRoot(id)
            if (root) editor.clearGrammarHighlights(root)
          }, sceneId)
          disposed.push(revision)
        }
      })
    })
    const state = { activeSceneId: 's', selectedSceneIds: ['s'], visibleSceneIds: ['s'], composingSceneIds: [] }
    services.update(state)
    await page.keyboard.press(key)
    expect(await sceneText(page)).toBe(`Dit is een ${word} test.`)
    expect(await caretOffset(page)).toBe(offset)
    const changes = await page.evaluate(() => (window as unknown as EditorWindow).captureWritingChanges())
    revision = changes[0].changes[0].expectedRevision + 1
    services.update(state)
    await expect.poll(() => disposed).toEqual([0])
    await expect(page.locator('.grammar-issue')).toHaveCount(0)
    expect(await caretOffset(page)).toBe(offset)
    await services.dispose()
  })
}

test('typing and deleting inside an underlined word keeps the caret where the writer put it', async ({ page }) => {
  await load(page, DUTCH)
  await flagWord(page, 11, 5)

  await caretAt(page, 13)
  await page.keyboard.type('x')
  await expect.poll(() => sceneText(page)).toBe('Dit is een wrxold test.')
  expect(await caretOffset(page)).toBe(14)
  await answerPendingCheck(page, 11, 6)
  expect(await caretOffset(page)).toBe(14)

  await page.keyboard.press('Backspace')
  await expect.poll(() => sceneText(page)).toBe('Dit is een wrold test.')
  expect(await caretOffset(page)).toBe(13)
  await answerPendingCheck(page, 11, 5)
  expect(await caretOffset(page)).toBe(13)

  await page.keyboard.press('Delete')
  await expect.poll(() => sceneText(page)).toBe('Dit is een wrld test.')
  expect(await caretOffset(page)).toBe(13)
  await answerPendingCheck(page, 11, 4)
  expect(await caretOffset(page)).toBe(13)

  // The next keystroke lands beside the previous one, not at the end of the word.
  await page.keyboard.type('o')
  await expect.poll(() => sceneText(page)).toBe('Dit is een wrold test.')
  expect(await caretOffset(page)).toBe(14)
})

test('retyping the end of an underlined word does not carry the underline onto new text', async ({ page }) => {
  await load(page, DUTCH)
  await flagWord(page, 11, 5)

  // Correct "wrold" by deleting its last three letters and typing them again.
  await caretAt(page, 16)
  for (let i = 0; i < 3; i++) await page.keyboard.press('Backspace')
  await page.keyboard.type('rld and more')
  await expect.poll(() => sceneText(page)).toBe('Dit is een wrrld and more test.')

  const html = await sceneHtml(page)
  expect(html).not.toMatch(/wavy|grammar-issue|text-decoration/)
  // Nothing in the live editor carries a proofing underline the checker did not place.
  const leaked = await page.locator('[data-writing-scene="s"] span').evaluateAll(spans =>
    spans.filter(span => !span.classList.contains('grammar-issue') && /wavy/.test(span.getAttribute('style') ?? '')).length)
  expect(leaked).toBe(0)
  const typedInsideIssue = await page.locator('.grammar-issue').evaluateAll(marks => marks.map(mark => mark.textContent ?? ''))
  for (const text of typedInsideIssue) expect(text).not.toContain('and more')
})

const SUGGESTED = '<p>Keep <del data-nl-change="c-del" data-nl-author="Ana" data-nl-at="2026-12-01T00:00:00.000Z">old</del><ins data-nl-change="c-ins" data-nl-author="Ana" data-nl-at="2026-12-01T00:00:00.000Z">new</ins> words.</p>'

test('#120: outside Suggestion Mode, underline and strikethrough clear suggestion markup and the text stays editable', async ({ page }) => {
  await load(page, SUGGESTED)
  await page.evaluate(() => (window as unknown as EditorWindow).setSuggestionMode(false, 'Ana'))

  // "Keep oldnew words." - the inserted "new" sits at 8..11, the deleted "old" at 5..8.
  await selectRange(page, 8, 11)
  await page.evaluate(() => (window as unknown as EditorWindow).toggleUnderline())
  await expect(page.locator('ins[data-nl-change]')).toHaveCount(0)

  await selectRange(page, 5, 8)
  await page.evaluate(() => (window as unknown as EditorWindow).toggleStrikethrough())
  await expect(page.locator('del[data-nl-change]')).toHaveCount(0)
  expect(await sceneHtml(page)).toBe('<p>Keep oldnew words.</p>')

  // Ordinary typing inside the former suggestion works and stays plain prose.
  await caretAt(page, 9)
  await page.keyboard.type('X')
  expect(await sceneHtml(page)).toBe('<p>Keep oldnXew words.</p>')
})

test('#120: suggestions can be accepted or rejected in place from the text', async ({ page }) => {
  await load(page, SUGGESTED)
  await page.evaluate(() => (window as unknown as EditorWindow).setSuggestionMode(false, 'Ana'))

  // Clicking a suggestion offers Accept / Reject right there.
  await page.locator('ins[data-nl-change]').click()
  const popup = page.locator('#suggestion-popup')
  await expect(popup).toBeVisible()
  await popup.locator('.sp-accept').click()
  await expect(popup).toBeHidden()
  expect(await sceneHtml(page)).toBe('<p>Keep <del data-nl-change="c-del" data-nl-author="Ana" data-nl-at="2026-12-01T00:00:00.000Z">old</del>new words.</p>')

  // The context menu offers the same choice; rejecting a deletion keeps the words.
  await page.locator('del[data-nl-change]').click({ button: 'right' })
  await page.locator('#context-menu [data-action="rejectSuggestion"]').click()
  expect(await sceneHtml(page)).toBe('<p>Keep oldnew words.</p>')
})

test('#120: typing at the edge of a suggestion outside Suggestion Mode writes plain prose', async ({ page }) => {
  await load(page, SUGGESTED)
  await page.evaluate(() => (window as unknown as EditorWindow).setSuggestionMode(false, 'Ana'))
  // Right after the inserted "new".
  await caretAt(page, 11)
  await page.keyboard.type('!')
  const html = await sceneHtml(page)
  expect(html).toContain('>new</ins>!')
})

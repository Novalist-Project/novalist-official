import { test, expect, type Page } from '@playwright/test'
import { dismissTour, enterWriting, launchApp, seedBook, type Harness } from './harness'

const prose = 'Frost put the kettle on, and Mira watched.'

async function seedNames(h: Harness, givenNames: string[]): Promise<void> {
  const { page } = h
  const { chapters: [chapter] } = await seedBook(h, { One: ['A'] }, 'Surnames', false)
  await h.rpc('scenes/write', [chapter.guid, chapter.scenes[0].id, `<p>${prose}</p>`, prose])
  for (const given of givenNames) {
    const made = await h.rpc<{ id: string }>('entities/create', ['character', given])
    await h.rpc('entities/update', ['character', made.id, { surname: 'Frost' }])
  }
  await page.evaluate(() => window.novalistStores.codex.getState().refresh())
  await dismissTour(page)
  await enterWriting(page)
  await page.locator('.binder-scene-row').first().click()
  const scene = page.frameLocator('.editor-frame').locator('[data-writing-scene]')
  await expect(scene.locator('p').filter({ hasText: prose })).toBeVisible({ timeout: 30_000 })
}

async function expectNameHover(page: Page, word: string, recognised: boolean): Promise<void> {
  const editor = page.frameLocator('.editor-frame').locator('#editor')
  const paragraph = editor.locator('[data-writing-scene] p').filter({ hasText: prose })
  const card = page.locator('.peek-card-anchor')

  await expect(editor.locator('[data-writing-scene] > .nv-page')).toHaveCount(1)
  await expect(async () => {
    // Re-enter after reflow so the editor sends a fresh hover event.
    await page.mouse.move(0, 0)
    await expect(card).toHaveCount(0)
    await paragraph.scrollIntoViewIfNeeded()
    const { position, alias } = await paragraph.evaluate((el, needle) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = (node.textContent ?? '').indexOf(needle)
        if (at < 0) continue
        const range = document.createRange()
        range.setStart(node, at)
        range.setEnd(node, at + needle.length)
        const rect = range.getClientRects()[0]
        const x = rect.left + rect.width / 2
        const y = rect.top + rect.height / 2
        const caret = document.caretRangeFromPoint(x, y)
        if (caret?.startContainer !== node || !range.isPointInRange(node, caret.startOffset)) {
          throw new Error(`Hover point missed ${needle}`)
        }
        const box = el.getBoundingClientRect()
        const editorWindow = window as typeof window & {
          findEntityAtPoint(x: number, y: number): { alias: string } | null
        }
        return {
          position: { x: x - box.left - el.clientLeft, y: y - box.top - el.clientTop },
          alias: editorWindow.findEntityAtPoint(x, y)?.alias ?? null
        }
      }
      throw new Error(`Missing word in prose: ${needle}`)
    }, word)

    // A missed pointer or timeout must never count as an ambiguous surname.
    expect(alias).toBe(recognised ? word : null)
    await paragraph.hover({ position, timeout: 2_000 })
    if (recognised) {
      await expect(card.locator('.peek-title')).toHaveText('Mira Frost', { timeout: 2_000 })
    } else {
      await expect(card).toHaveCount(0)
    }
  }).toPass({ timeout: 15_000 })
}

test('a surname is recognised in the prose', async () => {
  test.setTimeout(240_000)
  const h = await launchApp('nl-surname-')
  try {
    const page = h.page

    await seedNames(h, ['Mira'])

    // The backend offers the surname as its own target, which is what the editor
    // is handed to look for.
    const listed = await page.evaluate(
      async () =>
        (await window.novalistRpc.request('entities/list', ['character'])) as {
          name: string
          firstName: string | null
          surname: string | null
        }[]
    )
    expect(listed[0].name).toBe('Mira Frost')
    expect(listed[0].firstName).toBe('Mira')
    expect(listed[0].surname).toBe('Frost')

    // Both halves of the name, not just the one her friends use.
    await expectNameHover(page, 'Mira', true)
    await expectNameHover(page, 'Frost', true)
  } finally { await h.close() }
})

test('a surname two characters share is left alone rather than guessed at', async () => {
  test.setTimeout(240_000)
  const h = await launchApp('nl-surname2-')
  try {
    const page = h.page

    await seedNames(h, ['Mira', 'Tomas'])

    // The given name still resolves; the shared surname points at nobody, which
    // is better than pointing at whichever entry happened to be loaded first.
    await expectNameHover(page, 'Mira', true)
    await expectNameHover(page, 'Frost', false)
  } finally { await h.close() }
})

import { test, expect, type Page } from '@playwright/test'
import { dismissTour, enterWriting, launchApp, seedBook } from './harness'

async function expectNameHover(page: Page, word: string, recognised: boolean): Promise<void> {
  const editor = page.frameLocator('.editor-frame').locator('#editor')
  const paragraph = editor.locator('p').filter({ hasText: word }).first()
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

    await seedBook(h, { One: ['A'] })
    await dismissTour(page)
    await enterWriting(page)

    const mira = await h.rpc<{ id: string }>('entities/create', ['character', 'Mira'])
    await h.rpc('entities/update', ['character', mira.id, { surname: 'Frost' }])
    await page.evaluate(() => window.novalistStores.codex.getState().refresh())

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

    await page.locator('.binder-scene-row').first().click()
    const editor = page.frameLocator('.editor-frame').locator('#editor')
    await expect(editor).toBeVisible({ timeout: 30_000 })
    await editor.click()
    await page.keyboard.type('Frost put the kettle on. Nobody called her Mira any more.')
    await expect(editor).toContainText('kettle', { timeout: 15_000 })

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

    await seedBook(h, { One: ['A'] })
    await dismissTour(page)
    await enterWriting(page)

    for (const given of ['Mira', 'Tomas']) {
      const made = await h.rpc<{ id: string }>('entities/create', ['character', given])
      await h.rpc('entities/update', ['character', made.id, { surname: 'Frost' }])
    }
    await page.evaluate(() => window.novalistStores.codex.getState().refresh())

    await page.locator('.binder-scene-row').first().click()
    const editor = page.frameLocator('.editor-frame').locator('#editor')
    await expect(editor).toBeVisible({ timeout: 30_000 })
    await editor.click()
    await page.keyboard.type('Frost put the kettle on, and Mira watched.')
    await expect(editor).toContainText('kettle', { timeout: 15_000 })

    // The given name still resolves; the shared surname points at nobody, which
    // is better than pointing at whichever entry happened to be loaded first.
    await expectNameHover(page, 'Mira', true)
    await expectNameHover(page, 'Frost', false)
  } finally { await h.close() }
})

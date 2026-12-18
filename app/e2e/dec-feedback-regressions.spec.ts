import { expect, test } from '@playwright/test'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { launchApp, seedBook, dismissTour, resizeWindow, type Book } from './harness'

/**
 * Writer feedback regressions that need the real backend.
 *
 * - + Chapter, pressed while a scene is being edited, used to split the chapter at
 *   the caret: the scene and its prose moved into the new chapter and an empty
 *   "<title> (2)" scene stayed behind. It must add an empty chapter after the
 *   current one and leave every scene where it was.
 * - Gallery images could not be deleted at all.
 */

test('+ Chapter adds an empty chapter after the current one and moves no scene', async () => {
  const h = await launchApp('nl-plus-chapter-')
  try {
    const book = await seedBook(h, { One: ['Opening', 'Middle'], Two: ['Closing'] })
    const one = book.chapters.find(value => value.title === 'One')!
    const opening = one.scenes[0]
    await dismissTour(h.page)
    await resizeWindow(h, 1500, 900)
    await h.page.evaluate(async ({ chapterGuid, sceneId }) => {
      await window.novalistStores.project.getState().openScene(chapterGuid, sceneId)
    }, { chapterGuid: one.guid, sceneId: opening.id })
    const frame = h.page.frameLocator('iframe[title="editor"]')
    const source = frame.locator(`[data-writing-scene="${opening.id}"]`)
    await expect(source).toBeVisible()
    await source.click()
    await h.page.keyboard.type('Prose that stays home.')
    await h.page.evaluate(async () => { await window.novalistStores.project.getState().getWritingRegistry()!.flush() })

    await h.page.locator('button[data-command="writing.insertChapter"]').click()
    const dialog = h.page.getByRole('dialog', { name: /Insert chapter/ })
    await dialog.locator('input').fill('Interlude')
    await dialog.getByRole('button', { name: 'OK', exact: true }).click()

    await expect.poll(async () => {
      const errors = await h.page.locator('.writing-structure-error').allTextContents()
      if (errors.length) return errors
      // The structure command swaps the workspace; a read during the swap is refused, not wrong.
      return h.rpc<Book>('project/getState').then(state => state.chapters.map(chapter => chapter.title), () => null)
    }).toEqual(['One', 'Interlude', 'Two'])

    const after = await h.rpc<Book>('project/getState')
    const keptOne = after.chapters.find(value => value.guid === one.guid)!
    expect(keptOne.scenes.map(scene => scene.id)).toEqual(one.scenes.map(scene => scene.id))
    expect(keptOne.scenes.map(scene => scene.title)).toEqual(['Opening', 'Middle'])
    const interlude = after.chapters.find(value => value.title === 'Interlude')!
    expect(interlude.scenes).toHaveLength(1)
    // The new chapter's scene has a name of its own, not the chapter title again.
    expect(interlude.scenes[0].title).toBe('Scene 1')
    for (const chapter of after.chapters) {
      for (const scene of chapter.scenes) expect(scene.title).not.toMatch(/\(2\)$/)
    }
    await expect(source).toHaveText('Prose that stays home.')
    await expect(frame.locator(`[data-writing-scene="${interlude.scenes[0].id}"]`)).toHaveText('')
  } finally { await h.close() }
})

test('a gallery image can be deleted, with a warning when it is still in use', async () => {
  const h = await launchApp('nl-gallery-delete-')
  try {
    await seedBook(h, {})
    await dismissTour(h.page)
    // Distinct sizes: the gallery stores identical bytes once.
    const png = (width: number) => h.page.evaluate(width => {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = 16
      canvas.getContext('2d')!.fillRect(0, 0, width, 16)
      return canvas.toDataURL('image/png')
    }, width)
    const write = async (name: string, width: number): Promise<string> => {
      const path = join(h.workDir, name)
      writeFileSync(path, Buffer.from((await png(width)).split(',')[1], 'base64'))
      return path
    }
    const loose = await h.rpc<{ path: string; url: string }>('gallery/import', [await write('loose-sketch.png', 24)])
    const portrait = await h.rpc<{ path: string; url: string }>('gallery/import', [await write('hero-portrait.png', 32)])
    const hero = await h.rpc<{ id: string }>('entities/create', ['character', 'Hero'])
    await h.rpc('entities/addImage', ['character', hero.id, portrait.path, false])
    const project = await h.rpc<{ projectPath: string }>('project/getState')

    await h.page.evaluate(() => window.novalistStores.shell.getState().setMainView('gallery'))
    const cards = h.page.locator('.gallery-card')
    await expect(cards).toHaveCount(2)

    // An unused image: confirm, and it is gone from the gallery and the disk.
    await h.page.getByRole('button', { name: 'Delete loose-sketch.png', exact: true }).click()
    const confirm = h.page.getByRole('dialog', { name: 'Delete image' })
    await expect(confirm).toBeVisible()
    await expect(confirm.locator('.gallery-delete-warning')).toHaveCount(0)
    await confirm.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect(cards).toHaveCount(1)
    expect(existsSync(join(project.projectPath, loose.url))).toBe(false)

    // A portrait still used by a character: the dialog names where, and Cancel keeps it.
    await h.page.getByRole('button', { name: 'Delete hero-portrait.png', exact: true }).click()
    await expect(confirm.locator('.gallery-delete-warning')).toContainText('Hero')
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(confirm).toHaveCount(0)
    await expect(cards).toHaveCount(1)
    expect(existsSync(join(project.projectPath, portrait.url))).toBe(true)
  } finally { await h.close() }
})

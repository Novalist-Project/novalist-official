import { test, expect } from '@playwright/test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { dismissTour, launchApp, resizeWindow, seedBook } from './harness'

const columns = 'Name,Date,Ends,Pin this date,Timeline name,Who Was There,Where,Category,Link to Chapter,Description'

test('manage timelines and round-trip an outline from the desktop heading', async ({}, testInfo) => {
  const h = await launchApp('nl-timeline-outline-')
  try {
    await seedBook(h, { Chapter: ['Scene'] })
    await dismissTour(h.page)
    await resizeWindow(h, 1568, 900)
    await h.page.evaluate(() => window.novalistStores.shell.getState().setMainView('timeline'))

    const pane = h.page.locator('.pane-leaf[data-view="timeline"]')
    const heading = pane.locator('.desktop-view-heading')
    const outline = heading.getByRole('group', { name: 'Outline', exact: true })
    const tracks = pane.getByRole('combobox', { name: 'Timelines', exact: true })
    const add = heading.getByRole('button', { name: 'Add timeline', exact: true })
    const edit = heading.getByRole('button', { name: 'Edit timeline', exact: true })
    const remove = heading.getByRole('button', { name: 'Remove this timeline', exact: true })
    const filter = pane.getByRole('button', { name: 'Filter', exact: true })
    await expect(heading.getByRole('button', { name: 'Add Event', exact: true })).toBeVisible()
    await expect(pane.locator('.timeline-toolbar').getByRole('combobox', { name: 'Timelines' })).toBeVisible()
    await expect(filter).toHaveAttribute('aria-expanded', 'false')
    await filter.click()
    await expect(filter).toHaveAttribute('aria-expanded', 'true')
    await filter.click()
    await expect(heading.getByRole('button', { name: 'Filter', exact: true })).toBeVisible()
    await expect(edit).toBeDisabled()
    await expect(remove).toBeDisabled()

    await add.click()
    const addDialog = pane.getByRole('dialog', { name: 'Add timeline', exact: true })
    await addDialog.getByRole('textbox').fill('Draft notes')
    await addDialog.getByRole('button', { name: 'OK', exact: true }).click()
    await tracks.selectOption({ label: 'Draft notes' })
    await edit.click()
    const rename = pane.getByRole('dialog', { name: 'Rename', exact: true })
    await rename.getByRole('textbox').fill('Research')
    await rename.getByRole('button', { name: 'OK', exact: true }).click()
    await expect(heading.getByRole('group', { name: 'Timeline: Research', exact: true })).toBeVisible()
    await tracks.selectOption({ label: 'All timelines' })

    const input = join(h.workDir, 'input.csv')
    const output = join(h.workDir, 'output.csv')
    writeFileSync(input, `${columns}\n"Town, at dawn",2030-01-01,2030-01-02,True,Backstory,,,,,"A first line\nA second line"\nEnding,2030-01-03,,False,Research,,,,,\n`)
    // Substitute only the OS dialogs; the files, preload bridge, RPC and view are real.
    await h.app.evaluate(({ dialog }, paths) => {
      dialog.showOpenDialog = async (_window: unknown, options?: Electron.OpenDialogOptions) => {
        if (!options?.filters?.some(filter => filter.extensions.includes('csv'))) throw new Error('CSV filter missing')
        return { canceled: false, filePaths: [paths.input] }
      }
      dialog.showSaveDialog = async (_window: unknown, options?: Electron.SaveDialogOptions) => {
        if (options?.defaultPath !== paths.expectedDefault) throw new Error(`Unexpected export filename: ${options?.defaultPath}`)
        return { canceled: false, filePath: paths.output }
      }
    }, { input, output, expectedDefault: join(h.workDir, 'outline.csv') })
    const imported = pane.getByText('Town, at dawn', { exact: true })
    const ending = pane.getByText('Ending', { exact: true })
    await outline.getByRole('button', { name: 'Import Outline' }).click()
    await expect(imported).toBeVisible()
    await expect(ending).toBeVisible()
    await outline.getByRole('button', { name: 'Export Outline' }).click()
    await expect.poll(() => {
      try { return readFileSync(output, 'utf8') } catch { return '' }
    }).toContain('"Town, at dawn",2030-01-01,2030-01-02,True,Backstory')
    const csv = readFileSync(output, 'utf8').replace(/\r\n/g, '\n').replace(/^\uFEFF/, '')
    expect(csv.split('\n')[0]).toBe(columns)
    expect(csv).toContain('"A first line\nA second line"')

    await tracks.selectOption({ label: 'Backstory' })
    await expect(heading.getByRole('group', { name: 'Timeline: Backstory' })).toBeVisible()
    await expect(ending).toHaveCount(0)
    await h.page.mouse.move(0, 0)
    await h.page.screenshot({ path: testInfo.outputPath('timeline-layout.png'), animations: 'disabled' })

    await resizeWindow(h, 760, 800)
    await expect(outline.getByRole('button', { name: 'Import Outline' })).toBeInViewport()
    await expect(remove).toBeInViewport()
    await expect(tracks).toBeInViewport()

    const removal = pane.getByRole('dialog', { name: 'Remove this timeline', exact: true })
    const confirm = removal.getByRole('button', { name: 'Delete', exact: true })
    await remove.click()
    await expect(removal.getByRole('radio')).toHaveCount(3)
    await removal.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(imported).toBeVisible()
    await expect(tracks.locator('option:checked')).toHaveText('Backstory')

    await remove.click()
    await removal.getByRole('radio', { name: "Move to new 'Orphaned' timeline" }).check()
    await confirm.click()
    await tracks.selectOption({ label: 'Orphaned' })
    await expect(imported).toBeVisible()
    await remove.click()
    await removal.getByRole('radio', { name: 'Add to another timeline' }).check()
    await removal.getByRole('combobox', { name: 'Target timeline' }).selectOption({ label: 'Research' })
    await confirm.click()
    await tracks.selectOption({ label: 'Research' })
    await expect(imported).toBeVisible()
    await expect(ending).toBeVisible()
    await remove.click()
    await removal.getByRole('radio', { name: 'Delete events' }).check()
    await confirm.click()
    await expect(removal).toBeHidden()
    await expect(imported).toHaveCount(0)
    await expect(ending).toHaveCount(0)
  } finally {
    await h.close()
  }
})

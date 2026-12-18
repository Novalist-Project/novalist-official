import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import test from 'node:test'
import { buildSync } from 'esbuild'
import {
  getLastDialogDirectory,
  readDialogPaths,
  rememberDialogDirectory,
  resolveExistingDirectory,
  resolveSaveDefaultPath
} from '../src/main/dialog-paths.ts'

const require = createRequire(import.meta.url)

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), 'nl-dialog-paths-'))
  const store = join(root, 'settings', 'dialog-paths.json')
  return { root, store, dispose: () => rmSync(root, { recursive: true, force: true }) }
}

test('a picked directory is remembered per picker kind and as the shared last directory', () => {
  const { root, store, dispose } = sandbox()
  try {
    const images = join(root, 'images')
    const exports = join(root, 'exports')
    mkdirSync(images)
    mkdirSync(exports)
    rememberDialogDirectory(store, 'file', images)
    rememberDialogDirectory(store, 'save', exports)
    assert.equal(getLastDialogDirectory(store, 'file'), images)
    assert.equal(getLastDialogDirectory(store, 'save'), exports)
    // A picker kind used for the first time starts where the writer last was.
    assert.equal(getLastDialogDirectory(store, 'folder'), exports)
    assert.deepEqual(JSON.parse(readFileSync(store, 'utf8')), { file: images, save: exports, lastDir: exports })
  } finally { dispose() }
})

test('a remembered directory that was deleted falls back to its nearest existing ancestor', () => {
  const { root, store, dispose } = sandbox()
  try {
    const deep = join(root, 'a', 'b')
    mkdirSync(deep, { recursive: true })
    rememberDialogDirectory(store, 'folder', deep)
    rmSync(join(root, 'a'), { recursive: true })
    // GTK and the XDG portal silently open $HOME for a missing path.
    assert.equal(getLastDialogDirectory(store, 'folder'), root)
    assert.equal(resolveExistingDirectory(join(root, 'missing', 'deeper')), root)
    assert.equal(resolveExistingDirectory(undefined), undefined)
    assert.equal(resolveExistingDirectory('   '), undefined)
  } finally { dispose() }
})

test('nothing is remembered for a directory that does not exist, and a corrupt store reads as empty', () => {
  const { root, store, dispose } = sandbox()
  try {
    assert.deepEqual(readDialogPaths(store), {})
    assert.equal(getLastDialogDirectory(store, 'file'), undefined)
    mkdirSync(join(root, 'settings'))
    writeFileSync(store, '{not json', 'utf8')
    assert.deepEqual(readDialogPaths(store), {})
    writeFileSync(store, JSON.stringify({ file: 42, lastDir: root }), 'utf8')
    assert.deepEqual(readDialogPaths(store), { lastDir: root, folder: undefined, file: undefined, save: undefined })
  } finally { dispose() }
})

test('a save dialog proposes the suggested file name inside the last save directory', () => {
  const { root, store, dispose } = sandbox()
  try {
    assert.equal(resolveSaveDefaultPath(store, 'Novel.docx'), 'Novel.docx')
    assert.equal(resolveSaveDefaultPath(store, undefined), undefined)
    rememberDialogDirectory(store, 'save', root)
    assert.equal(resolveSaveDefaultPath(store, 'Novel.docx'), join(root, 'Novel.docx'))
    assert.equal(resolveSaveDefaultPath(store, ''), root)
    const absolute = join(root, 'elsewhere', 'Fixed.pdf')
    assert.equal(resolveSaveDefaultPath(store, absolute), absolute)
  } finally { dispose() }
})

function loadSpellcheck() {
  const compiled = buildSync({
    entryPoints: [fileURLToPath(new URL('../src/main/spellcheck.ts', import.meta.url))],
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'], write: false
  }).outputFiles[0].text
  const module = { exports: {} }
  runInNewContext(compiled, {
    module, exports: module.exports, process, console,
    require(name) {
      if (name === 'electron') return { ipcMain: { on() {}, handle() {} }, BrowserWindow: class {}, Menu: {}, session: {} }
      return require(name)
    }
  })
  return module.exports
}

test('spelling languages match the bare dictionary tags Chromium ships on Linux and Windows', () => {
  const { supportedLanguages } = loadSpellcheck()
  // Dutch writer who also writes English: both dictionaries must load.
  assert.deepEqual([...supportedLanguages(['nl', 'en'], ['en-US', 'en-GB', 'nl'])], ['nl', 'en-US'])
  assert.deepEqual([...supportedLanguages(['nl-NL', 'en-GB'], ['en-US', 'en-GB', 'nl'])], ['nl', 'en-GB'])
  assert.deepEqual([...supportedLanguages(['NL', ' ', 'xx'], ['nl'])], ['nl'])
  assert.deepEqual([...supportedLanguages(['nl', 'nl-NL'], ['nl'])], ['nl'])
  // macOS reports no list; the system checker decides.
  assert.deepEqual([...supportedLanguages(['nl', 'en-GB'], [])], ['nl-NL', 'en-GB'])
})

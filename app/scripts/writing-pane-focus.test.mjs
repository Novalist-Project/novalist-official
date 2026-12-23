import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { WritingFocusOwner } from '../src/main/writing-focus.ts'

const directory = fileURLToPath(new URL('..', import.meta.url))
const sources = {
  writingEditingClaims: `export const writingEditingClaims = { focus: (source, registry, ref) => globalThis.editingClaims.push(ref.sceneId), blur() {} };`,
  WritingSharedPresence: `export class WritingSharedPresence { update() {} close() {} }`,
  projectStore: `const state = { editors: {}, setContextScene() {} }; export const editorPane = (state, id) => state.editors[id] ?? {};
    export const useProjectStore = { getState: () => state, setState: update => Object.assign(state, update(state)) };`,
  shellStore: `export const useShellStore = { getState: () => ({ activePaneId: 'pane', setActivePane() {} }) };`,
  writingHistory: `export const acceptSharedWritingTransaction = () => {}; export const acceptWritingTransaction = () => {}; export const getWritingHistory = () => {};`,
  sharedWritingSessions: `export const createSharedWritingBinding = () => {}; export const getSharedWritingSession = () => {};`,
  SharedWritingHistory: `export class SharedWritingHistory {}`,
  sharedWritingAnnotations: `export const getSharedWritingAnnotations = () => ({ observe: () => () => {} }); export const refreshSharedWritingAnnotations = () => {};`,
  sharedProjectNotifications: `export const useSharedProjectRevision = { subscribe: () => () => {}, getState: () => 0 };`,
  writingNavigation: `export const registerWritingNavigation = () => () => {};`,
  writingAnnotationMessages: `export const applyWritingAnnotations = () => {}; export const handleWritingAnnotationMessage = () => false; export const pushWritingAnnotations = () => {};`
}
const result = await build({ stdin: { resolveDir: directory, contents: `
  export { WritingPaneController } from './src/renderer/src/views/editor/writingPaneController';
  export { useProjectStore } from './src/renderer/src/stores/projectStore';` },
  bundle: true, write: false, platform: 'node', format: 'esm', plugins: [{ name: 'controller-dependencies', setup(builder) {
    builder.onResolve({ filter: /./ }, args => {
      const key = args.path.split('/').at(-1)
      if (key in sources) return { path: key, namespace: 'fixture' }
    })
    builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: sources[args.path] }))
  } }] })
const { WritingPaneController, useProjectStore } = await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`)
const settle = () => new Promise(resolve => setImmediate(resolve))

function fixture() {
  globalThis.editingClaims = []
  useProjectStore.setState(() => ({ editors: {} }))
  let focusedWindow = 1, focusedPane = 'a', backendScene = null, delayClaim = null, delayActivation = null
  const claims = [], activations = [], errors = []
  const focus = new WritingFocusOwner(async (method, params) => {
    claims.push(params)
    if (delayClaim) await delayClaim
  }, () => focusedWindow)
  globalThis.window = { novalist: { claimWritingFocus: (source, epoch) => focus.claim(focusedWindow, source, epoch) } }
  const pane = (id, owner, selectedScene = id) => {
    const ref = { bookId: 'book', draftId: 'draft', chapterGuid: 'chapter', sceneId: selectedScene }
    useProjectStore.setState(state => ({ editors: { ...state.editors, [id]: { chapterGuid: ref.chapterGuid, sceneId: id } } }))
    const controller = new WritingPaneController(id, { ready() {}, selection() {}, projection() {}, error: error => errors.push(error), structure() {} })
    controller.registry = { context: { workspaceEpoch: 1 }, activate: async (ref, lease) => {
      if (delayActivation) await delayActivation
      activations.push({ scene: ref.sceneId, ...lease }); backendScene = ref.sceneId; return true
    } }
    controller.references.set(selectedScene, ref)
    controller.ready({ document: { hasFocus: () => focusedWindow === owner && focusedPane === id },
      configureWritingTextMapping() {}, setWritingContext() {}, setWritingStructureEnabled() {},
      getWritingSelection: () => ({ anchor: { sceneId: selectedScene, offset: 0 }, focus: { sceneId: selectedScene, offset: 0 } }),
      writingServiceState: () => null })
    return controller
  }
  return { pane, claims, activations, errors, backend: () => backendScene,
    focus: (id, owner) => { focusedPane = id; focusedWindow = owner },
    delayClaim: value => { delayClaim = value }, delayActivation: value => { delayActivation = value } }
}

for (const detached of [false, true]) test(`returning to ${detached ? 'a detached window' : 'a retained pane'} reclaims the unchanged scene`, async () => {
  const f = fixture(), a = f.pane('a', 1), b = f.pane('b', detached ? 2 : 1)
  a.message({ type: 'focused' }); await settle()
  for (let i = 0; i < 5; i++) a.message({ type: 'writingSelectionChanged' })
  await settle(); assert.equal(f.claims.length, 1)
  f.focus('b', detached ? 2 : 1); b.message({ type: 'focused' }); await settle()
  assert.equal(f.backend(), 'b')
  f.focus('a', 1); a.message({ type: 'focused' }); await settle()
  assert.equal(f.backend(), 'a'); assert.equal(f.claims.length, 3)
  assert.deepEqual(f.activations.map(item => item.scene), ['a', 'b', 'a'])
  assert.deepEqual(globalThis.editingClaims, ['a', 'b', 'a'])
  assert.deepEqual(f.errors, [])
})

test('a delayed claim from a blurred window cannot reactivate its old scene', async () => {
  const f = fixture(), a = f.pane('a', 1), b = f.pane('b', 2)
  let release
  f.delayClaim(new Promise(resolve => { release = resolve }))
  a.message({ type: 'focused' })
  f.delayClaim(null); f.focus('b', 2); b.message({ type: 'focused' }); await settle()
  release(); await settle()
  assert.deepEqual(f.activations.map(item => item.scene), ['b'])
  assert.deepEqual(globalThis.editingClaims, ['b'])
})

test('a delayed activation cannot restore a scene removed by explicit scope navigation', async () => {
  const f = fixture(), a = f.pane('a', 1)
  let release
  f.delayActivation(new Promise(resolve => { release = resolve }))
  a.message({ type: 'focused' })
  await settle()
  a.references = new Map([['b', { bookId: 'book', draftId: 'draft', chapterGuid: 'chapter', sceneId: 'b' }]])
  release()
  await settle()
  assert.deepEqual(globalThis.editingClaims, [], 'the obsolete activation must not replace the new scope anchor')
  assert.deepEqual(f.errors, [])
})

for (const stage of ['delayClaim', 'delayActivation']) {
  test(`explicit scene navigation survives ${stage} before React updates the old projection`, async () => {
    const f = fixture(), a = f.pane('a', 1)
    let release
    f[stage](new Promise(resolve => { release = resolve }))
    a.message({ type: 'focused' })
    await settle()
    useProjectStore.setState(state => ({ editors: {
      ...state.editors, a: { ...state.editors.a, chapterGuid: 'other-chapter', sceneId: 'shared-destination' }
    } }))
    release()
    await settle()
    assert.equal(useProjectStore.getState().editors.a.sceneId, 'shared-destination')
    assert.equal(useProjectStore.getState().editors.a.chapterGuid, 'other-chapter')
    assert.deepEqual(globalThis.editingClaims, [])
    assert.deepEqual(f.errors, [])
  })
}

test('caret navigation within a manuscript activates its new scene from the previous store anchor', async () => {
  const f = fixture(), a = f.pane('a', 1, 'b')
  assert.equal(useProjectStore.getState().editors.a.sceneId, 'a')
  a.message({ type: 'writingSelectionChanged' })
  await settle()
  assert.equal(useProjectStore.getState().editors.a.sceneId, 'b')
  assert.equal(f.backend(), 'b')
  assert.deepEqual(globalThis.editingClaims, ['b'])
  assert.deepEqual(f.errors, [])
})

function projectionFixture(selection, retainedSelection = selection, paneId = 'pane', registry = { context: { workspaceEpoch: 1 } }) {
  const calls = [], errors = []
  const roots = new Map(['first', 'second'].map((id, index) => [id, { isConnected: true,
    getBoundingClientRect: () => ({ top: index ? 300 : -500, bottom: index ? 900 : -100 }) }]))
  const refs = ['first', 'second'].map(sceneId => ({ bookId: 'book', draftId: 'draft', chapterGuid: 'chapter', sceneId }))
  let domProjection = refs
  const controller = new WritingPaneController(paneId, { ready() {}, selection() {}, projection() {}, structure() {}, error: reason => errors.push(reason) })
  controller.registry = registry
  controller.references = new Map(refs.map(ref => [ref.sceneId, ref]))
  controller.ready({ configureWritingTextMapping() {}, setWritingContext() {}, setWritingStructureEnabled() {},
    document: { getElementById: () => ({ getBoundingClientRect: () => ({ top: 100, bottom: 700 }) }),
      querySelectorAll: () => domProjection.map(ref => ({ dataset: { writingScene: ref.sceneId } })),
      createRange: () => { let point; return { setStart(node) { point = node }, collapse() {},
        getBoundingClientRect: () => ({ top: point.top, bottom: point.top + 20, height: 20 }) } } },
    writingDomPoint: point => ({ node: { top: roots.get(point.sceneId).getBoundingClientRect().top + 20 + point.offset }, offset: 0 }),
    getWritingSceneRoot: id => roots.get(id),
    captureWritingChanges: () => [], getWritingSelection: retainChromeBookmark => retainChromeBookmark ? retainedSelection : selection,
    writingServiceState: () => null,
    setWritingProjection(next) { domProjection = next }, focusEditor: () => calls.push('focus'),
    revealWritingPoint: (point, viewportOffset, placeCaret = true) =>
      calls.push({ reveal: point, ...(viewportOffset !== undefined ? { viewportOffset } : {}), ...(!placeCaret ? { placeCaret } : {}) }),
    restoreWritingSelection: range => calls.push({ selection: range }) })
  controller.project(refs)
  return { controller, refs, calls, errors, roots, domProjection: refs => { domProjection = refs } }
}

for (const visible of [true, false]) test(`returning to writing retains the viewport with a ${visible ? 'visible' : 'scrolled-away'} caret`, () => {
  const point = { sceneId: visible ? 'second' : 'first', offset: 15, affinity: 'after' }
  const selection = { anchor: { ...point, offset: 10 }, focus: point }
  const before = projectionFixture(selection)
  before.controller.message({ type: 'writingProjectionApplied' })
  before.controller.dispose()
  const after = projectionFixture(null, null, 'pane', before.controller.registry)
  assert.deepEqual(after.calls, [])
  after.controller.message({ type: 'writingProjectionApplied' })
  const target = visible ? point : { sceneId: 'second', offset: 0, affinity: 'after' }
  assert.deepEqual(after.calls, ['focus', { reveal: target, viewportOffset: visible ? 235 : 220 },
    { selection: visible ? selection : { anchor: target, focus: target } }])
})

test('opening another scene while away overrides the saved manuscript position', () => {
  const before = projectionFixture(null)
  before.controller.message({ type: 'writingProjectionApplied' })
  before.controller.dispose()
  useProjectStore.setState(() => ({ editors: { pane: before.refs[0] } }))
  const after = projectionFixture(null, null, 'pane', before.controller.registry)
  after.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(after.calls, [])
})

test('Focus scene waits for projection application and preserves the caret range inside its target', () => {
  const selection = { anchor: { sceneId: 'second', offset: 12, affinity: 'after' }, focus: { sceneId: 'second', offset: 5, affinity: 'after' } }
  const f = projectionFixture(selection)
  f.controller.focusScene(f.refs[1])
  f.controller.project([f.refs[1]])
  assert.deepEqual(f.calls, [], 'a deferred IME projection must not reveal the old surface')
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls, ['focus', { reveal: selection.focus }, { selection }])
  assert.deepEqual(f.errors, [])
})

test('a background pane reveals its scene without taking the selection from the active pane', () => {
  const f = projectionFixture(null, null, 'background')
  f.controller.message({ type: 'writingProjectionApplied' })
  const point = { sceneId: 'second', offset: 0, affinity: 'after' }
  assert.equal(f.controller.reveal(f.refs[1], { anchor: point, focus: point }), true)
  assert.deepEqual(f.calls, [{ reveal: point, placeCaret: false }])
})

test('Focus scene starts at the target beginning when the caret belongs to another scene', () => {
  const f = projectionFixture({ anchor: { sceneId: 'first', offset: 12 }, focus: { sceneId: 'first', offset: 12 } })
  f.controller.focusScene(f.refs[1])
  f.controller.project([f.refs[1]])
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls[1], { reveal: { sceneId: 'second', offset: 0, affinity: 'after' } })
  assert.deepEqual(f.calls[2].selection.anchor, f.calls[2].selection.focus)
  f.calls.length = 0
  f.controller.focusScene(f.refs[1])
  assert.equal(f.calls.length, 3, 'an already narrowed projection still reveals immediately')
})

test('a changed workspace discards pending Focus scene navigation', () => {
  const f = projectionFixture(null)
  f.controller.focusScene(f.refs[1])
  f.controller.registry = { context: { workspaceEpoch: 2 } }
  f.controller.project([f.refs[1]])
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls, [])
})

test('Focus scene replaces a chrome bookmark that belongs to another scene', () => {
  const f = projectionFixture(null, { anchor: { sceneId: 'first', offset: 12 }, focus: { sceneId: 'first', offset: 12 } })
  f.controller.focusScene(f.refs[1])
  f.controller.project([f.refs[1]])
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls[1], { reveal: { sceneId: 'second', offset: 0, affinity: 'after' } })
  assert.deepEqual(f.calls[2].selection.anchor, f.calls[2].selection.focus)
})

test('a changed workspace discards a retained chrome caret awaiting scope projection', () => {
  const f = projectionFixture(null, { anchor: { sceneId: 'second', offset: 12 }, focus: { sceneId: 'second', offset: 12 } })
  assert.deepEqual(f.controller.retainScopePosition(), f.refs[1])
  f.controller.restoreScopePosition([f.refs[1]])
  f.controller.registry = { context: { workspaceEpoch: 2 } }
  f.controller.project([f.refs[1]])
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls, [])
})

test('scope change rejects a retained chrome bookmark outside the current document', () => {
  const f = projectionFixture(null, { anchor: { sceneId: 'removed', offset: 12 }, focus: { sceneId: 'removed', offset: 12 } })
  assert.deepEqual(f.controller.retainScopePosition(), f.refs[1])
  f.controller.restoreScopePosition([f.refs[1]])
  f.controller.project([f.refs[1]])
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls[1], { reveal: { sceneId: 'second', offset: 0, affinity: 'after' }, viewportOffset: 220 })
})

test('a newer scope choice cancels a deferred Focus scene request', () => {
  const f = projectionFixture(null)
  f.controller.focusScene(f.refs[1])
  f.controller.project([f.refs[1]])
  f.controller.cancelSceneFocus()
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls, [])
})

test('scope narrowing retains the visible caret and waits for the exact new projection', () => {
  const selection = { anchor: { sceneId: 'second', offset: 12, affinity: 'after' }, focus: { sceneId: 'second', offset: 5, affinity: 'after' } }
  const f = projectionFixture(selection)
  assert.deepEqual(f.controller.retainScopePosition(), f.refs[1])
  f.controller.restoreScopePosition([f.refs[1]])
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls, [], 'an old projection acknowledgement must not consume the scope position')
  f.controller.project([f.refs[1]])
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls, ['focus', { reveal: selection.focus, viewportOffset: 225 }, { selection }])
})

test('scope expansion restores a range in a multi-scene projection at the same viewport offset', () => {
  const selection = { anchor: { sceneId: 'second', offset: 12, affinity: 'after' }, focus: { sceneId: 'second', offset: 5, affinity: 'after' } }
  const f = projectionFixture(selection)
  f.controller.project([f.refs[1]])
  f.controller.message({ type: 'writingProjectionApplied' })
  f.controller.retainScopePosition()
  f.controller.restoreScopePosition(f.refs)
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls, [])
  f.controller.project(f.refs)
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls, ['focus', { reveal: selection.focus, viewportOffset: 225 }, { selection }])
})

test('scope change uses the visible scene when the old caret is scrolled out of view', () => {
  const f = projectionFixture({ anchor: { sceneId: 'first', offset: 12, affinity: 'after' }, focus: { sceneId: 'first', offset: 12, affinity: 'after' } })
  f.roots.get('second').getBoundingClientRect = () => ({ top: -60, bottom: 900 })
  assert.deepEqual(f.controller.retainScopePosition(), f.refs[1])
  f.controller.restoreScopePosition([f.refs[1]])
  f.controller.project([f.refs[1]])
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls[1], { reveal: { sceneId: 'second', offset: 0, affinity: 'after' }, viewportOffset: -140 })
})

test('scope restoration retains its request until the projected scene root is attached', () => {
  const selection = { anchor: { sceneId: 'second', offset: 5, affinity: 'after' }, focus: { sceneId: 'second', offset: 5, affinity: 'after' } }
  const f = projectionFixture(selection)
  f.controller.retainScopePosition()
  f.controller.restoreScopePosition([f.refs[1]])
  f.controller.project([f.refs[1]])
  f.roots.get('second').isConnected = false
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls, [])
  f.roots.get('second').isConnected = true
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.equal(f.calls.length, 3)
})

test('scope restoration collapses a range only when its other endpoint leaves the projection', () => {
  const f = projectionFixture({ anchor: { sceneId: 'first', offset: 12, affinity: 'after' }, focus: { sceneId: 'second', offset: 5, affinity: 'after' } })
  f.controller.retainScopePosition()
  f.controller.restoreScopePosition([f.refs[1]])
  f.controller.project([f.refs[1]])
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls[2].selection.anchor, f.calls[2].selection.focus)
})

test('a queued old projection notification cannot restore while the DOM still contains the old run', () => {
  const selection = { anchor: { sceneId: 'second', offset: 5, affinity: 'after' }, focus: { sceneId: 'second', offset: 5, affinity: 'after' } }
  const f = projectionFixture(selection)
  f.controller.retainScopePosition()
  f.controller.restoreScopePosition([f.refs[1]])
  f.controller.project([f.refs[1]])
  f.domProjection(f.refs)
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls, [])
  f.domProjection([f.refs[1]])
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.equal(f.calls.length, 3)
})

test('newer explicit navigation supersedes a scope position awaiting projection', () => {
  const f = projectionFixture({ anchor: { sceneId: 'second', offset: 5, affinity: 'after' }, focus: { sceneId: 'second', offset: 5, affinity: 'after' } })
  f.controller.message({ type: 'writingProjectionApplied' })
  f.controller.retainScopePosition()
  const point = { sceneId: 'first', offset: 2, affinity: 'after' }
  assert.equal(f.controller.reveal(f.refs[0], { anchor: point, focus: point }), true)
  f.calls.length = 0
  f.controller.restoreScopePosition(f.refs)
  f.controller.project(f.refs)
  f.controller.message({ type: 'writingProjectionApplied' })
  assert.deepEqual(f.calls, [], 'a delayed scope request must not undo newer explicit navigation')
})

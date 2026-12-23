import { editorPane, useProjectStore } from '../../stores/projectStore'
import type { WritingDocumentRegistry } from '../../stores/writingDocuments'
import type { EditorWindow } from './editorBridge'
import type { SceneRef, WritingPoint, WritingSelection } from './writingTypes'

interface ViewPosition {
  ref: SceneRef
  selection: WritingSelection
  viewportOffset: number
}

const viewPositions = new WeakMap<WritingDocumentRegistry, Map<string, ViewPosition & { sceneId: string | null }>>()

function pointBounds(editor: EditorWindow | null, point: WritingPoint): DOMRect | null {
  const position = editor?.writingDomPoint(point)
  if (!position || !editor) return null
  const range = editor.document.createRange()
  range.setStart(position.node, position.offset)
  range.collapse(true)
  return range.getBoundingClientRect()
}

/** How far below the top of the view the caret stands, while the view shows it. */
export function caretViewportOffset(editor: EditorWindow | null): number | undefined {
  const selection = editor?.getWritingSelection()
  const viewport = editor?.document.getElementById('editor-wrapper')?.getBoundingClientRect()
  const caret = selection && pointBounds(editor, selection.focus)
  if (!viewport || !caret?.height || caret.bottom <= viewport.top || caret.top >= viewport.bottom) return undefined
  return caret.top - viewport.top
}

export function visiblePosition(editor: EditorWindow | null, references: ReadonlyMap<string, SceneRef>): ViewPosition | null {
  const viewport = editor?.document.getElementById('editor-wrapper')?.getBoundingClientRect()
  if (!editor || !viewport || viewport.bottom <= viewport.top) return null
  let selection = editor.getWritingSelection(true)
  let ref = selection && references.get(selection.focus.sceneId)
  let bounds = ref && selection ? pointBounds(editor, selection.focus) : null
  if (!ref || !bounds?.height || bounds.bottom <= viewport.top || bounds.top >= viewport.bottom) {
    ref = undefined
    const visible = editor.writingServiceState()?.visibleSceneIds
    const candidates = visible?.length ? visible : [...references.keys()]
    for (const id of candidates) {
      const root = editor.getWritingSceneRoot(id)
      if (!root?.isConnected) continue
      const rect = root.getBoundingClientRect()
      if (rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue
      if (ref && bounds && rect.top >= bounds.top) continue
      const candidate = references.get(id)
      if (!candidate) continue
      ref = candidate
      bounds = rect
    }
    if (!ref) return null
    const point: WritingPoint = { sceneId: ref.sceneId, offset: 0, affinity: 'after' }
    selection = { anchor: point, focus: point }
    const caret = pointBounds(editor, point)
    if (caret?.height) bounds = caret
  }
  if (!selection || !bounds) return null
  return { ref, selection, viewportOffset: bounds.top - viewport.top }
}

export function saveViewPosition(registry: WritingDocumentRegistry, paneId: string, position: ViewPosition): void {
  let panes = viewPositions.get(registry)
  if (!panes) {
    panes = new Map()
    viewPositions.set(registry, panes)
  }
  const { sceneId } = editorPane(useProjectStore.getState(), paneId)
  panes.set(paneId, { ...position, sceneId })
}

export function takeViewPosition(registry: WritingDocumentRegistry, paneId: string): ViewPosition | undefined {
  const panes = viewPositions.get(registry)
  if (!panes) return
  const saved = panes.get(paneId)
  panes.delete(paneId)
  if (saved && saved.sceneId === editorPane(useProjectStore.getState(), paneId).sceneId) return saved
}

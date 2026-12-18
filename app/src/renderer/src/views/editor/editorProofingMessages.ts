import { useSettingsStore } from '../../stores/settingsStore'
import { useEditorBridge } from '../../stores/editorBridgeStore'
import { learnWord } from '../../shell/useSpellCheck'
import { rpc } from '../../rpc/client'
import { checkGrammar } from '../../proofing/grammar'
import { hardBandColors } from './editorConfiguration'
import type { EditorHandlerContext, EditorMessageHandlers } from './editorMessageContext'

export function createEditorProofingMessages(context: EditorHandlerContext): EditorMessageHandlers {
  const { editorRef } = context
  let readabilityRequest: AbortController | null = null
  return {
    grammarStatusChanged: () => {
      const editor = editorRef.current
      if (editor) useEditorBridge.getState().updateProofingStatus(editor)
    },
    grammarCheckRequest: (message) => {
      const editor = editorRef.current
      if (!editor) return
      const requestId = Number(message.requestId)
      void checkGrammar(String(message.plainText ?? ''))
        .then((issues) => {
          if (editorRef.current === editor)
            editor.setGrammarIssues(JSON.stringify(issues), requestId)
        })
        .catch(() => {
          // Offline or endpoint unavailable: clear underlines quietly.
          if (editorRef.current === editor) editor.setGrammarIssues('[]', requestId)
        })
    },
    replaceMisspelling: (message) => {
      window.novalist.replaceMisspelling(String(message.replacement ?? ''))
    },
    addToDictionary: (message) => {
      // This used to reach LanguageTool's dictionary alone, which needs a
      // paid account and left the writer's own list empty and the red
      // underline exactly where it was.
      void learnWord(String(message.word ?? '')).then(() => {
        // Chromium re-checks a live element when its spellcheck attribute
        // changes, so re-pushing the setting is what lifts the underline
        // off the word now instead of at the next keystroke.
        const enabled = useSettingsStore.getState().view?.effective.spellCheckEnabled ?? true
        editorRef.current?.setSpellCheck(enabled)
      })
    },
    disableGrammarRule: (message) => {
      const ruleId = String(message.ruleId ?? '').trim()
      if (!ruleId) return
      const current = useSettingsStore.getState().view?.global.grammarCheckDisabledRules
      const list = Array.isArray(current)
        ? current.filter((rule): rule is string => typeof rule === 'string' && rule.trim().length > 0)
        : []
      if (list.some((rule) => rule.toLowerCase() === ruleId.toLowerCase())) return
      void useSettingsStore.getState().update('global', {
        grammarCheckDisabledRules: [...list, ruleId]
      })
    },
    readabilityRequest: (message) => {
      const editor = editorRef.current
      if (!editor) return
      readabilityRequest?.abort()
      const request = new AbortController()
      readabilityRequest = request
      const requestId = typeof message.requestId === 'number' ? message.requestId : undefined
      const sceneId = message.sceneId
      const current = (): boolean => !request.signal.aborted && editorRef.current === editor &&
        (!sceneId || editor?.getWritingSelection()?.focus.sceneId === sceneId)
      void rpc
        .request<{ level: string }[]>('style/sentenceReadability', [
          String(message.plainText ?? '')
        ], { signal: request.signal })
        .then((sentences) => {
          if (!current()) return
          // Only the two hard bands are painted. Tinting every sentence
          // turns the page into a heat map you stop reading; what a writer
          // needs is the handful of sentences that fight the reader.
          const colors = hardBandColors()
          editorRef.current?.setReadability(
            JSON.stringify({
              sentences: sentences.filter((s) => s.level in colors),
              colors
            }), requestId
          )
        })
        .catch(() => { if (current()) editor.setReadability('{"sentences":[]}', requestId) })
    }
  }
}

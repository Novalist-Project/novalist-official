import {
  AlignCenter,
  AlignJustify,
  AlignLeft,
  AlignRight,
  Gauge,
  History,
  List,
  ListOrdered,
  Mic,
  PilcrowLeft,
  PilcrowRight,
  PenLine,
  Plus,
  Settings2,
  Square,
  Volume2
} from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { runCommand } from '../../shell/commands'
import { MotionPresence } from '../../shell/MotionPresence'
import { useSettingsStore } from '../../stores/settingsStore'
import { useShellStore } from '../../stores/shellStore'
import { useProjectStore } from '../../stores/projectStore'
import { useSceneSuggestions } from '../../shell/useSceneSuggestions'
import { DictationBar } from '../../dictation/DictationBar'
import { useDictation } from '../../dictation/dictationStore'
import { dismissOnAndroidBack } from '../../mobile/backEvents'
import type { WritingFrameAdapter } from './writingFrameAdapter'

export interface FormattingState {
  bold: boolean
  italic: boolean
  underline: boolean
  strikethrough: boolean
  highlight: boolean
  alignment: 'left' | 'center' | 'right' | 'justify'
  /** The direction the caret's paragraph reads in, explicit or resolved from its content. */
  direction: 'ltr' | 'rtl'
  /** Named block style on the paragraph the caret is in; empty for body text. */
  paragraphStyle: string
  bulletList: boolean
  numberList: boolean
  /** True only for a non-empty text selection. */
  hasSelection: boolean
  linkActive: boolean
  entityAtCaret: boolean
}

interface EditorToolbarProps {
  formatting: FormattingState
  /** True while the scene is being read back, so the bar offers Stop. */
  speaking: boolean
  active: boolean
  writing?: WritingFrameAdapter
}

/**
 * The writing view's own command bar.
 *
 * It used to hold the inline marks, the link, Comment and Footnote as well -
 * every one of them a second copy of a button already in the floating toolbar
 * that appears over a selection, and Comment and Footnote a third copy of one
 * already in the context menu. It also swapped its whole contents depending on
 * whether anything was selected, so the row of buttons a writer had just
 * learned moved out from under them the moment they dragged across a word.
 *
 * Under the placement law it keeps what acts on the paragraph the caret is in
 * and on the open scene - structure, not inline formatting - and that set does
 * not change as the selection does. Anything acting on selected text lives in
 * the floating toolbar over the selection, and nowhere else.
 */
// placement-container: viewBar
const PARAGRAPH_STYLES = ['', 'heading', 'subheading', 'blockquote', 'poetry'] as const

type ToolbarButton = {
  command: string
  labelKey: string
  active: boolean
  icon: React.ComponentType<{ size?: number; strokeWidth?: number }>
}

/**
 * Left and right stay physical. In a right-to-left interface the group reads
 * Right, Center, Left, Justify so each icon sits on the side it aligns to.
 */
function alignmentButtons(alignment: FormattingState['alignment'], rtl: boolean): ToolbarButton[] {
  const left = { command: 'paragraph.alignLeft', labelKey: 'blockStyle.left', active: alignment === 'left', icon: AlignLeft }
  const center = { command: 'paragraph.alignCenter', labelKey: 'blockStyle.center', active: alignment === 'center', icon: AlignCenter }
  const right = { command: 'paragraph.alignRight', labelKey: 'blockStyle.right', active: alignment === 'right', icon: AlignRight }
  const justify = { command: 'paragraph.alignJustify', labelKey: 'blockStyle.justify', active: alignment === 'justify', icon: AlignJustify }
  return rtl ? [right, center, left, justify] : [left, center, right, justify]
}

/**
 * Shown only in a right-to-left interface. The pilcrow arrows are physical, so
 * they are never mirrored: the arrow points the way the text runs.
 */
function directionButtons(direction: FormattingState['direction']): ToolbarButton[] {
  return [
    { command: 'paragraph.directionRtl', labelKey: 'blockStyle.directionRtl', active: direction === 'rtl', icon: PilcrowLeft },
    { command: 'paragraph.directionLtr', labelKey: 'blockStyle.directionLtr', active: direction === 'ltr', icon: PilcrowRight }
  ]
}

function useEditorToolbar(formatting: FormattingState, writing?: WritingFrameAdapter) {
  const { t, i18n } = useTranslation()
  const [optionsOpen, setOptionsOpen] = useState(false)
  const recording = useDictation((s) => s.recording || s.starting)
  const suggesting = useShellStore((s) => s.suggestionMode)
  const effective = useSettingsStore((s) => s.view?.effective)

  const buttons: ToolbarButton[] = [
    {
      command: 'paragraph.bulletList',
      labelKey: 'blockStyle.bulletList',
      active: formatting.bulletList,
      icon: List
    },
    {
      command: 'paragraph.numberList',
      labelKey: 'blockStyle.numberList',
      active: formatting.numberList,
      icon: ListOrdered
    },
    ...alignmentButtons(formatting.alignment, i18n.dir() === 'rtl'),
    ...(i18n.dir() === 'rtl' ? directionButtons(formatting.direction) : [])
  ]

  /** One writing preference, flipped where the writer is already editing. */
  const option = (option: {
    setting: string
    command: string
    labelKey: string
    icon?: React.JSX.Element
  }): React.JSX.Element => (
    <label key={option.setting} data-command={option.command}>
      <input
        type="checkbox"
        checked={option.setting === 'pageViewEnabled' && writing ? writing.pageViewEnabled : (effective as Record<string, unknown> | undefined)?.[option.setting] === true}
        onChange={() => option.setting === 'pageViewEnabled' && writing ? writing.changePageView?.(!writing.pageViewEnabled) : runCommand(option.command)}
      />
      {option.icon}
      {t(option.labelKey)}
    </label>
  )

  return { t, buttons, recording, suggesting, optionsOpen, setOptionsOpen, option }
}

export function EditorToolbar({ formatting, speaking, active, writing }: EditorToolbarProps): React.JSX.Element {
  const { t, buttons, recording, suggesting, optionsOpen, setOptionsOpen, option } = useEditorToolbar(formatting, writing)

  return (
    <div className="editor-toolbar">
      <div className="editor-toolbar-primary" role="toolbar" aria-label={t('blockStyle.toolbar')}>
        <select
          className="editor-toolbar-style"
          data-command="paragraph.style.body paragraph.style.heading paragraph.style.subheading paragraph.style.blockquote paragraph.style.poetry"
          value={formatting.paragraphStyle}
          title={t('blockStyle.label')}
          aria-label={t('blockStyle.label')}
          onChange={(event) =>
            runCommand(`paragraph.style.${event.target.value || 'body'}`)
          }
        >
          <option value="mixed" disabled>{t('writing.mixedStyles')}</option>
          {PARAGRAPH_STYLES.map((style) => (
            <option key={style || 'body'} value={style}>
              {t(`blockStyle.${style || 'body'}`)}
            </option>
          ))}
        </select>
        {writing && <>
          <button type="button" className="writing-structure-action" data-command="writing.sceneBreak" onMouseDown={event => event.preventDefault()}
            onClick={() => writing.requestStructure?.('sceneBreak')}>
            <Plus size={14} />{t('unifiedWriting.scene')}
          </button>
          <button type="button" className="writing-structure-action" data-command="writing.insertChapter" onMouseDown={event => event.preventDefault()}
            onClick={() => writing.requestStructure?.('insertChapter')}>
            <Plus size={14} />{t('unifiedWriting.chapter')}
          </button>
        </>}
        {buttons.map(({ command, labelKey, active, icon: Icon }) => (
          <button
            type="button"
            key={command}
            data-command={command}
            className={`editor-toolbar-button${active ? ' active' : ''}`}
            title={t(labelKey)}
            aria-label={t(labelKey)}
            aria-pressed={active}
            onClick={() => runCommand(command)}
          >
            <Icon size={15} strokeWidth={1.75} />
          </button>
        ))}

        <span className="toolbar-spacer" />
        <button type="button" data-command="write.dictate"
          className={`editor-toolbar-button${recording ? ' active' : ''}`}
          title={t('dictation.title')} aria-label={t('dictation.title')} aria-pressed={recording}
          onMouseDown={(e) => e.preventDefault()} onClick={() => runCommand('write.dictate')}>
          <Mic size={15} strokeWidth={1.75} />
        </button>
        {/* The scene's own history. It was a button on the main toolbar, which
            is the project's bar - a snapshot is of the scene in front of you. */}
        <button
          type="button"
          data-command="write.snapshots"
          className="editor-toolbar-button"
          title={t('shell.snapshots')}
          aria-label={t('shell.snapshots')}
          onClick={() => runCommand('write.snapshots')}
        >
          <History size={15} strokeWidth={1.75} />
        </button>
        <button
          type="button"
          data-command="write.suggestionMode"
          className={`editor-toolbar-button${suggesting ? ' active' : ''}`}
          title={t('suggestions.mode')}
          aria-label={t('suggestions.mode')}
          aria-pressed={suggesting}
          onClick={() => runCommand('write.suggestionMode')}
        >
          <PenLine size={15} strokeWidth={1.75} />
        </button>
        <button
          type="button"
          className={`editor-toolbar-button${optionsOpen ? ' active' : ''}`}
          title={t('blockStyle.writingOptions')}
          aria-label={t('blockStyle.writingOptions')}
          aria-expanded={optionsOpen}
          onClick={() => setOptionsOpen((open) => !open)}
        >
          <Settings2 size={15} strokeWidth={1.75} />
        </button>
      </div>

      <MotionPresence collapse>{speaking && <div>
        <div className="editor-mode-bar" role="status">
          <span>{t('blockStyle.readAloudActive')}</span>
          <button type="button" onClick={() => runCommand('write.readAloud')}>
            <Square size={14} strokeWidth={1.75} />
            {t('blockStyle.exitMode')}
          </button>
        </div>
      </div>}</MotionPresence>
      <SuggestionModeBar suggesting={suggesting} />
      {active && <DictationBar />}

      <MotionPresence collapse>{optionsOpen && <div>
        <div
          className="editor-writing-options"
          role="dialog"
          aria-label={t('blockStyle.writingOptions')}
          onKeyDown={(event) => dismissOnAndroidBack(event, () => setOptionsOpen(false))}
        >
          {option({
            setting: 'readabilityHighlighting',
            command: 'write.readability',
            labelKey: 'blockStyle.readability',
            icon: <Gauge size={15} strokeWidth={1.75} />
          })}
          {option({
            setting: 'composeDimming',
            command: 'write.composeDimming',
            labelKey: 'blockStyle.composeDimming'
          })}
          {option({
            setting: 'typewriterScrollEnabled',
            command: 'write.typewriterScrolling',
            labelKey: 'blockStyle.typewriterScrolling'
          })}
          {option({
            setting: 'pageViewEnabled',
            command: 'write.pageView',
            labelKey: 'blockStyle.pageView'
          })}
          <button
            type="button"
            data-command="write.readAloud"
            onClick={() => runCommand('write.readAloud')}
          >
            {speaking ? (
              <Square size={15} strokeWidth={1.75} />
            ) : (
              <Volume2 size={15} strokeWidth={1.75} />
            )}
            {t(speaking ? 'blockStyle.readAloudStop' : 'blockStyle.readAloud')}
          </button>
          <button type="button" onClick={() => useShellStore.getState().openSettings('editor')}>
            {t('blockStyle.moreWritingSettings')}
          </button>
        </div>
      </div>}</MotionPresence>
      {/* placement-container: end */}
    </div>
  )
}

function SuggestionModeBar({ suggesting }: { suggesting: boolean }): React.JSX.Element {
  const chapterGuid = useProjectStore((s) => s.openChapterGuid)
  const sceneId = useProjectStore((s) => s.openSceneId)
  if (!chapterGuid || !sceneId) return <SuggestionBarContent suggesting={suggesting} pending={0} />
  return <SceneSuggestionBar chapterGuid={chapterGuid} sceneId={sceneId} suggesting={suggesting} />
}

function SceneSuggestionBar({
  chapterGuid,
  sceneId,
  suggesting
}: {
  chapterGuid: string
  sceneId: string
  suggesting: boolean
}): React.JSX.Element {
  const { suggestions, answer } = useSceneSuggestions(chapterGuid, sceneId)
  return <SuggestionBarContent suggesting={suggesting} pending={suggestions.length} answer={answer} />
}

/**
 * Suggestion Mode status plus review actions. The bar stays visible after the
 * mode is switched off while the open scene still holds tracked suggestions,
 * so the writer can settle them without hunting for the inbox.
 */
function SuggestionBarContent({
  suggesting,
  pending,
  answer
}: {
  suggesting: boolean
  pending: number
  answer?: (accept: boolean) => Promise<void>
}): React.JSX.Element {
  const { t } = useTranslation()
  const visible = suggesting || pending > 0
  return (
    <MotionPresence collapse>
      {visible && (
        <div>
          <div className="editor-mode-bar" role="status" data-testid="suggestion-mode-bar">
            <span>
              {suggesting ? t('blockStyle.suggestionActive') : t('suggestions.pendingCount', { count: pending })}
            </span>
            {pending > 0 && answer && (
              <>
                <button type="button" onClick={() => void answer(true)}>
                  {t('suggestions.acceptAll')}
                </button>
                <button type="button" onClick={() => void answer(false)}>
                  {t('suggestions.rejectAll')}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const shell = useShellStore.getState()
                    if (!shell.inspectorVisible) shell.toggleInspector()
                    shell.setInspectorTab('inbox')
                  }}
                >
                  {t('suggestions.review')}
                </button>
              </>
            )}
            {suggesting && (
              <button type="button" onClick={() => runCommand('write.suggestionMode')}>
                <Square size={14} strokeWidth={1.75} />
                {t('blockStyle.exitMode')}
              </button>
            )}
          </div>
        </div>
      )}
    </MotionPresence>
  )
}

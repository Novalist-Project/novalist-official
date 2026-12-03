import { useState } from 'react'
import { useDialogKeyboard } from '../../shell/useDialogKeyboard'
import { useWorkspaceDialogGuard } from '../../shell/useWorkspaceDialogGuard'
import { MotionPresence } from '../../shell/MotionPresence'
import { rpc } from '../../rpc/client'

import { ConfirmDialog } from '../../shell/ConfirmDialog'
import { InputDialog } from '../../shell/InputDialog'
import { TimelineEventEditor } from './TimelineEventEditor'
import { anchors, type TimelineDto, type timelinePresentation } from './timelineModel'
type TimelineViewState = ReturnType<typeof timelinePresentation>

export function TimelineDialogs({ addingTimeline, t, setAddingTimeline, setData, renamingTimeline, data, setRenamingTimeline, removingTimeline, setRemovingTimeline, pending, setPending, save, manualId }: { addingTimeline: TimelineViewState['addingTimeline']; t: TimelineViewState['t']; setAddingTimeline: TimelineViewState['setAddingTimeline']; setData: TimelineViewState['setData']; renamingTimeline: TimelineViewState['renamingTimeline']; data: TimelineViewState['data']; setRenamingTimeline: TimelineViewState['setRenamingTimeline']; removingTimeline: TimelineViewState['removingTimeline']; setRemovingTimeline: TimelineViewState['setRemovingTimeline']; pending: TimelineViewState['pending']; setPending: TimelineViewState['setPending']; save: TimelineViewState['save']; manualId: TimelineViewState['manualId'] }): React.JSX.Element {
  return <>
      <MotionPresence>{addingTimeline && (
        <InputDialog
          title={t('timeline.addTimeline')}
          onCancel={() => setAddingTimeline(false)}
          onSubmit={(name) => {
            setAddingTimeline(false)
            void rpc.request<TimelineDto>('timeline/addTimeline', [name]).then(setData)
          }}
        />
      )}</MotionPresence>
      <MotionPresence>{renamingTimeline && (
        <InputDialog
          title={t('explorer.contextRename')}
          initialValue={data.timelines.find((l) => l.id === data.activeTimelineId)?.name ?? ''}
          onCancel={() => setRenamingTimeline(false)}
          onSubmit={(name) => {
            setRenamingTimeline(false)
            void rpc
              .request<TimelineDto>('timeline/renameTimeline', [data.activeTimelineId, name])
              .then(setData)
          }}
        />
      )}</MotionPresence>
      <MotionPresence>{removingTimeline && (
        <RemoveTimelineDialog data={data} t={t} onCancel={() => setRemovingTimeline(false)} onRemoved={setData} />
      )}</MotionPresence>
      <MotionPresence>{pending?.kind === 'create' && (
        <TimelineEventEditor
          initial={null}
          timelines={data.timelines}
          activeTimelineId={data.activeTimelineId}
          anchors={anchors(data, null)}
          onCancel={() => setPending(null)}
          onSubmit={(draft) => {
            setPending(null)
            void save(draft, null)
          }}
        />
      )}</MotionPresence>
      <MotionPresence>{pending?.kind === 'edit' && (
        <TimelineEventEditor
          initial={pending.event}
          timelines={data.timelines}
          activeTimelineId={data.activeTimelineId}
          anchors={anchors(data, manualId(pending.event))}
          onCancel={() => setPending(null)}
          onDelete={() => {
            const event = pending.event
            setPending({ kind: 'delete', event })
          }}
          onSubmit={(draft) => {
            const id = manualId(pending.event)
            setPending(null)
            void save(draft, id)
          }}
        />
      )}</MotionPresence>
      <MotionPresence>{pending?.kind === 'delete' && (
        <ConfirmDialog
          title={t('explorer.deleteTitle')}
          message={pending.event.title}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            const id = manualId(pending.event)
            setPending(null)
            void rpc.request<TimelineDto>('timeline/deleteEvent', [id]).then(setData)
          }}
        />
      )}</MotionPresence>
  </>
}

function RemoveTimelineDialog({ data, t, onCancel, onRemoved }: {
  data: TimelineDto
  t: TimelineViewState['t']
  onCancel: () => void
  onRemoved: TimelineViewState['setData']
}): React.JSX.Element {
  useWorkspaceDialogGuard()
  const keyboard = useDialogKeyboard(onCancel)
  const others = data.timelines.filter((line) => line.id !== data.activeTimelineId)
  const [disposition, setDisposition] = useState('move')
  const [target, setTarget] = useState(others[0]?.id ?? '')
  const [error, setError] = useState('')
  return (
    <div className="dialog-overlay" onPointerDown={(e) => e.target === e.currentTarget && onCancel()}>
      <div className="dialog-card" role="dialog" aria-modal="true" aria-label={t('timeline.removeTimeline')} {...keyboard}>
        <div className="dialog-title">{t('timeline.removeTimeline')}</div>
        <p className="dialog-message">{t('timeline.removeTimelinePrompt')}</p>
        <label><input type="radio" name="timeline-disposition" checked={disposition === 'move'} onChange={() => setDisposition('move')} /> {t('timeline.removeOptionMove')}</label>
        <select className="dialog-input" aria-label={t('timeline.selectTargetTimeline')} value={target} disabled={disposition !== 'move'} onChange={(e) => setTarget(e.target.value)}>
          {others.map((line) => <option key={line.id} value={line.id}>{line.name}</option>)}
        </select>
        <label><input type="radio" name="timeline-disposition" checked={disposition === 'delete'} onChange={() => setDisposition('delete')} /> {t('timeline.removeOptionDelete')}</label>
        <label><input type="radio" name="timeline-disposition" checked={disposition === 'orphan'} onChange={() => setDisposition('orphan')} /> {t('timeline.removeOptionOrphan')}</label>
        {error && <p role="alert">{error}</p>}
        <div className="dialog-actions">
          <button className="dialog-button" onClick={onCancel}>{t('dialog.cancel')}</button>
          <button className="dialog-button danger" disabled={disposition === 'move' && !target} onClick={() => {
            void rpc.request<TimelineDto>('timeline/deleteTimeline', [data.activeTimelineId, disposition, target])
              .then((result) => { onRemoved(result); onCancel() })
              .catch((reason: unknown) => setError(reason instanceof Error ? reason.message : String(reason)))
          }}>{t('explorer.contextDelete')}</button>
        </div>
      </div>
    </div>
  )
}

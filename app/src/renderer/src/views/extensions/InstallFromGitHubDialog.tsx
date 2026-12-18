import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { AlertTriangle } from 'lucide-react'
import { useDialogKeyboard } from '../../shell/useDialogKeyboard'
import { useWorkspaceDialogGuard } from '../../shell/useWorkspaceDialogGuard'
import { useExtensionsStore } from '../../stores/extensionsStore'

interface InstallFromGitHubDialogProps {
  onClose(): void
}

function resolveGitHubError(code: string | null, t: (key: string) => string): string {
  switch (code) {
    case 'invalidUrl':
      return t('extensions.github.errorInvalidUrl')
    case 'noReleases':
      return t('extensions.github.errorNoReleases')
    case 'noZipAsset':
      return t('extensions.github.errorNoZipAsset')
    case 'rateLimited':
      return t('extensions.github.errorRateLimited')
    case 'networkError':
      return t('extensions.github.errorNetwork')
    case 'untrustedHost':
      return t('extensions.github.errorUntrustedHost')
    case 'invalidPackage':
      return t('extensions.github.errorInvalidPackage')
    case 'alreadyInstalled':
      return t('extensions.github.errorAlreadyInstalled')
    case 'tooLarge':
      return t('extensions.github.errorFileTooLarge')
    case 'disabled':
      return t('extensions.unavailable.title')
    default:
      return code || t('extensions.github.errorGeneric')
  }
}

export function InstallFromGitHubDialog({
  onClose
}: InstallFromGitHubDialogProps): React.JSX.Element {
  useWorkspaceDialogGuard()
  const { t } = useTranslation()
  const installFromGitHub = useExtensionsStore((s) => s.installFromGitHub)
  const [url, setUrl] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const hintId = useId()
  const keyboard = useDialogKeyboard(() => {
    if (!busy) onClose()
  })

  const submit = async (): Promise<void> => {
    const trimmed = url.trim()
    if (!trimmed || busy) return
    setBusy(true)
    setError(null)
    try {
      const result = await installFromGitHub(trimmed)
      if (result.success) {
        onClose()
      } else if (result.error !== 'cancelled') {
        setError(resolveGitHubError(result.error, t))
      }
    } catch {
      setError(t('extensions.github.errorGeneric'))
    } finally {
      setBusy(false)
    }
  }

  const title = t('extensions.github.dialogTitle')

  return (
    <div
      className="dialog-overlay"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose()
      }}
    >
      <div
        className="dialog-card"
        role="dialog"
        aria-modal="true"
        aria-label={title}
        aria-describedby={hintId}
        {...keyboard}
      >
        <div className="dialog-title">{title}</div>
        <p className="dialog-message" id={hintId}>
          {t('extensions.github.dialogHint')}
        </p>
        <input
          type="url"
          className="dialog-input"
          value={url}
          disabled={busy}
          autoFocus
          placeholder={t('extensions.github.urlPlaceholder')}
          onChange={(e) => {
            setUrl(e.target.value)
            if (error) setError(null)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              e.stopPropagation()
              void submit()
            }
          }}
        />
        <div className="github-install-warning" role="note">
          <AlertTriangle size={14} strokeWidth={2} aria-hidden />
          <span>{t('extensions.github.trustWarning')}</span>
        </div>
        {error && <p className="extensions-error">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="dialog-button" disabled={busy} onClick={onClose}>
            {t('dialog.cancel')}
          </button>
          <button
            type="button"
            className="dialog-button primary"
            disabled={busy || url.trim().length === 0}
            onClick={() => void submit()}
          >
            {busy ? t('extensions.store.installing') : t('extensions.github.install')}
          </button>
        </div>
      </div>
    </div>
  )
}

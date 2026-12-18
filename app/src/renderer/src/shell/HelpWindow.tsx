import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { rpc } from '../rpc/client'
import { useSettingsStore } from '../stores/settingsStore'
import { useUiScaleStore } from '../stores/uiScaleStore'
import { loadUserAssets } from '../stores/userAssets'
import { HelpOverlay } from './HelpOverlay'
import type { ManualTarget } from './helpTargets'

interface HelpTargetParams {
  file?: string
  anchor?: string
  query?: string
}

/** A manual address is a page; without one the manual opens on its front page. */
function toManualTarget({ file, anchor, query }: HelpTargetParams): ManualTarget | undefined {
  if (!file) return undefined
  return { file, ...(anchor ? { anchor } : {}), ...(query ? { query } : {}) }
}

function readInitialHelpTarget(): ManualTarget | undefined {
  const params = new URLSearchParams(window.location.search)
  return toManualTarget({
    file: params.get('file') ?? undefined,
    anchor: params.get('anchor') ?? undefined,
    query: params.get('query') ?? undefined
  })
}

/**
 * Independent OS window hosting the Novalist User Manual so writers can keep
 * help beside the manuscript or on another monitor.
 */
export function HelpWindow(): React.JSX.Element {
  const { t } = useTranslation()
  const [target, setTarget] = useState<ManualTarget | undefined>(() => readInitialHelpTarget())

  useEffect(() => {
    document.title = t('help.title')
  }, [t])

  useEffect(() => {
    useUiScaleStore.getState().apply()
    let active = true
    const hydrate = async (): Promise<void> => {
      try {
        await loadUserAssets()
        if (active) await useSettingsStore.getState().load()
      } catch {
        // Manual still renders with bundled defaults if backend settings are unavailable.
      }
    }
    const stopReconnect = rpc.onReconnected(() => {
      void hydrate()
    })
    void rpc.connect().then(hydrate).catch(() => {})
    const stopNavigate = window.novalist.onHelpNavigate?.((next) => {
      setTarget(toManualTarget(next))
    })
    return () => {
      active = false
      stopReconnect()
      stopNavigate?.()
    }
  }, [])

  return <HelpOverlay standalone initialTarget={target} onClose={() => window.close()} />
}

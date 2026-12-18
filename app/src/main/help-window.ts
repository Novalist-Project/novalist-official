import { app, BrowserWindow, ipcMain, screen } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { clampWindowToDisplay, createAppWindow, material } from './window-appearance'
import { attachLiquidGlass } from './glass'

export interface HelpWindowTarget {
  file?: string
  anchor?: string
  query?: string
}

interface HelpWindowBounds {
  x: number
  y: number
  width: number
  height: number
}

function boundsFile(): string {
  return join(process.env.NOVALIST_SETTINGS_DIR ?? app.getPath('userData'), 'help-window.json')
}

function loadBounds(): HelpWindowBounds | null {
  try {
    const parsed = JSON.parse(readFileSync(boundsFile(), 'utf8')) as Partial<HelpWindowBounds>
    if (
      typeof parsed.x === 'number' &&
      typeof parsed.y === 'number' &&
      typeof parsed.width === 'number' &&
      typeof parsed.height === 'number' &&
      Number.isFinite(parsed.x) &&
      Number.isFinite(parsed.y) &&
      parsed.width >= 480 &&
      parsed.height >= 360
    ) {
      return { x: parsed.x, y: parsed.y, width: parsed.width, height: parsed.height }
    }
  } catch {
    // First run or unreadable preferences.
  }
  return null
}

function saveBounds(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  try {
    writeFileSync(boundsFile(), JSON.stringify(win.getNormalBounds()), 'utf8')
  } catch {
    // Window placement persistence is best-effort.
  }
}

/**
 * Opens the Novalist User Manual in its own independent window so writers can
 * move it aside or onto a second monitor while continuing to edit.
 */
export function registerHelpWindow(attachLifecycle: (window: BrowserWindow) => void): void {
  let helpWin: BrowserWindow | null = null

  ipcMain.handle('novalist:open-help-window', (_event, target?: HelpWindowTarget) => {
    const normalized: HelpWindowTarget = {
      file: typeof target?.file === 'string' && target.file.trim() ? target.file.trim() : undefined,
      anchor: typeof target?.anchor === 'string' && target.anchor.trim() ? target.anchor.trim() : undefined,
      query: typeof target?.query === 'string' && target.query.trim() ? target.query.trim() : undefined
    }

    if (helpWin && !helpWin.isDestroyed()) {
      if (helpWin.isMinimized()) helpWin.restore()
      helpWin.show()
      helpWin.focus()
      helpWin.webContents.send('novalist:help-navigate', normalized)
      return true
    }

    const saved = loadBounds()
    const geometry = saved
      ? { x: saved.x, y: saved.y, width: saved.width, height: saved.height, minWidth: 520, minHeight: 400 }
      : { width: 960, height: 700, minWidth: 520, minHeight: 400 }

    const created = createAppWindow(geometry, {
      frame: true,
      titleBarStyle: 'default',
      minimizable: true,
      maximizable: true,
      fullscreenable: true,
      skipTaskbar: false
    })
    helpWin = created
    created.setMenuBarVisibility(false)
    if (saved) {
      const display = screen.getDisplayMatching(saved)
      const area = display.workArea
      const width = Math.min(saved.width, area.width)
      const height = Math.min(saved.height, area.height)
      const x = Math.max(area.x, Math.min(saved.x, area.x + area.width - width))
      const y = Math.max(area.y, Math.min(saved.y, area.y + area.height - height))
      created.setBounds({ x, y, width, height })
    }
    if (material === 'glass') {
      created.webContents.once('did-finish-load', () => {
        if (!created.isDestroyed()) attachLiquidGlass(created)
      })
    }
    created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    attachLifecycle(created)
    created.once('ready-to-show', () => {
      if (!created.isDestroyed()) created.show()
    })
    created.on('unmaximize', () => clampWindowToDisplay(created))
    created.on('move', () => saveBounds(created))
    created.on('resize', () => saveBounds(created))
    created.on('close', () => saveBounds(created))
    created.on('closed', () => {
      if (helpWin === created) helpWin = null
    })

    const query: Record<string, string> = { help: '1' }
    if (normalized.file) query.file = normalized.file
    if (normalized.anchor) query.anchor = normalized.anchor
    if (normalized.query) query.query = normalized.query

    if (process.env.ELECTRON_RENDERER_URL) {
      const url = new URL(process.env.ELECTRON_RENDERER_URL)
      for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v)
      void created.loadURL(url.toString())
    } else {
      void created.loadFile(join(__dirname, '../renderer/index.html'), { query })
    }
    return true
  })
}

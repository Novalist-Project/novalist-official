import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'

export type DialogBucket = 'folder' | 'file' | 'save'

export interface DialogPathsState {
  lastDir?: string
  folder?: string
  file?: string
  save?: string
}

/**
 * Walks up from a remembered directory until an existing directory is found.
 * Linux GTK/XDG Portal file choosers silently fall back to $HOME when given a
 * deleted or unmounted path, so validating ancestors avoids losing proximity.
 */
export function resolveExistingDirectory(candidate: string | undefined): string | undefined {
  let current = candidate?.trim()
  while (current) {
    try {
      if (existsSync(current) && statSync(current).isDirectory()) return current
    } catch {
      // Ignore permission errors and keep walking up.
    }
    const parent = dirname(current)
    if (!parent || parent === current) break
    current = parent
  }
  return undefined
}

export function readDialogPaths(storeFile: string): DialogPathsState {
  try {
    const raw = readFileSync(storeFile, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      lastDir: typeof parsed.lastDir === 'string' ? parsed.lastDir : undefined,
      folder: typeof parsed.folder === 'string' ? parsed.folder : undefined,
      file: typeof parsed.file === 'string' ? parsed.file : undefined,
      save: typeof parsed.save === 'string' ? parsed.save : undefined
    }
  } catch {
    return {}
  }
}

export function getLastDialogDirectory(storeFile: string, bucket: DialogBucket): string | undefined {
  const state = readDialogPaths(storeFile)
  return resolveExistingDirectory(state[bucket]) ?? resolveExistingDirectory(state.lastDir)
}

export function rememberDialogDirectory(storeFile: string, bucket: DialogBucket, directory: string): void {
  const existing = resolveExistingDirectory(directory)
  if (!existing) return
  const state = readDialogPaths(storeFile)
  state[bucket] = existing
  state.lastDir = existing
  try {
    mkdirSync(dirname(storeFile), { recursive: true })
    writeFileSync(storeFile, JSON.stringify(state, null, 2), 'utf8')
  } catch {
    // Remembering the last directory is best-effort and must never break picking.
  }
}

export function resolveSaveDefaultPath(storeFile: string, defaultName: string | undefined): string | undefined {
  const trimmed = defaultName?.trim()
  if (trimmed && isAbsolute(trimmed)) return trimmed
  const dir = getLastDialogDirectory(storeFile, 'save')
  if (!dir) return trimmed || undefined
  return trimmed ? join(dir, basename(trimmed)) : dir
}

import { rpc } from '../rpc/client'
import { useSettingsStore } from '../stores/settingsStore'
import { loadSpellDictionary } from './spellDictionary'

export interface GrammarIssue {
  message: string
  offset: number
  length: number
  type: 'spelling' | 'grammar' | 'style'
  replacements: string[]
  ruleId?: string | null
  ruleName?: string | null
}

function readDisabledRules(): string[] {
  const raw = useSettingsStore.getState().view?.global.grammarCheckDisabledRules
  return Array.isArray(raw)
    ? raw.filter((rule): rule is string => typeof rule === 'string' && rule.trim().length > 0)
    : []
}

export async function checkGrammar(text: string): Promise<GrammarIssue[]> {
  const effective = useSettingsStore.getState().view?.effective
  if (!effective?.grammarCheckEnabled || !text.trim()) return []
  const disabledRules = readDisabledRules()
  if (effective.grammarCheckProvider !== 'harper') {
    return rpc.request<GrammarIssue[]>('grammar/check', [text])
  }

  // The backend contributes extension rules only when Harper is selected;
  // it must not contact LanguageTool, even if an account is still configured.
  const extensions = rpc.request<GrammarIssue[]>('grammar/check', [text])
  const local = (async () => {
    if (!/^en(?:-|$)/i.test(effective.grammarCheckLanguage)) return []
    const [{ checkHarper }, words] = await Promise.all([
      import('./harper'),
      loadSpellDictionary()
    ])
    return checkHarper(text, effective.grammarCheckLanguage, words, disabledRules)
  })()
  const [issues, extra] = await Promise.all([local, extensions])
  return [...issues, ...extra]
}

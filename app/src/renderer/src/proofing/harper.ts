import { Dialect, SuggestionKind, WorkerLinter } from 'harper.js'
import { binaryInlined } from 'harper.js/binaryInlined'
import type { GrammarIssue } from './grammar'

let linter: WorkerLinter | undefined
let dictionary = ''
let disabledConfigKey = ''
let appliedDisabledRules = new Set<string>()
let pending: Promise<unknown> = Promise.resolve()

function dialectFor(language: string): Dialect {
  switch (language.toLowerCase()) {
    case 'en-gb':
    case 'en-nz':
    case 'en-za': return Dialect.British
    case 'en-au': return Dialect.Australian
    case 'en-ca': return Dialect.Canadian
    case 'en-in': return Dialect.Indian
    default: return Dialect.American
  }
}

function formatRuleName(ruleId: string): string {
  return ruleId
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
}

/** Serialize configuration and checks so split panes cannot change a running check's dialect. */
export function checkHarper(
  text: string,
  language: string,
  words: string[],
  disabledRules: string[] = []
): Promise<GrammarIssue[]> {
  const task = pending.then(async () => {
    linter ??= new WorkerLinter({ binary: binaryInlined, dialect: dialectFor(language) })
    if (await linter.getDialect() !== dialectFor(language)) {
      await linter.setDialect(dialectFor(language))
      // Harper rebuilds its internal linter when the dialect changes, which
      // also drops imported words and lint config even if saved settings are unchanged.
      dictionary = ''
      disabledConfigKey = ''
      appliedDisabledRules = new Set()
    }
    const nextDictionary = JSON.stringify(words)
    if (dictionary !== nextDictionary) {
      await linter.clearWords()
      await linter.importWords(words)
      dictionary = nextDictionary
    }

    const normalizedDisabled = [...new Set(disabledRules.map((rule) => rule.trim()).filter(Boolean))].sort()
    const nextDisabledKey = JSON.stringify(normalizedDisabled)
    if (disabledConfigKey !== nextDisabledKey) {
      const configPatch: Record<string, boolean | null> = {}
      for (const prev of appliedDisabledRules) {
        if (!normalizedDisabled.includes(prev)) configPatch[prev] = null
      }
      for (const rule of normalizedDisabled) {
        configPatch[rule] = false
      }
      if (Object.keys(configPatch).length > 0) {
        await linter.setLintConfig(configPatch)
      }
      appliedDisabledRules = new Set(normalizedDisabled)
      disabledConfigKey = nextDisabledKey
    }

    const disabledLookup = new Set(normalizedDisabled.map((rule) => rule.toLowerCase()))
    const organized = await linter.organizedLints(text, { language: 'plaintext' })
    const issues: GrammarIssue[] = []
    for (const [ruleId, lints] of Object.entries(organized)) {
      const ruleDisabled = disabledLookup.has(ruleId.toLowerCase())
      for (const lint of lints) {
        const span = lint.span()
        const suggestions = lint.suggestions()
        try {
          if (ruleDisabled) continue
          // harper.js exposes UTF-16 offsets, matching the editor's plain-text
          // map even when the scene contains characters represented by pairs.
          const original = text.slice(span.start, span.end)
          const kind = lint.lint_kind()
          issues.push({
            message: lint.message(),
            offset: span.start,
            length: span.end - span.start,
            type: kind === 'Spelling' ? 'spelling'
              : ['Style', 'WordChoice', 'Formatting'].includes(kind) ? 'style' : 'grammar',
            replacements: suggestions.slice(0, 5).map((suggestion) =>
              suggestion.kind() === SuggestionKind.InsertAfter
                ? original + suggestion.get_replacement_text()
                : suggestion.get_replacement_text()
            ),
            ruleId,
            ruleName: formatRuleName(ruleId)
          })
        } finally {
          suggestions.forEach((suggestion) => suggestion.free())
          span.free()
          lint.free()
        }
      }
    }
    return issues.sort((a, b) => a.offset - b.offset || b.length - a.length)
  })
  pending = task.catch(() => {})
  return task
}

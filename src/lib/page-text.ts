import type { Strings, UiLang } from './i18n'

export function applyPageText(doc: Pick<Document, 'getElementById' | 'documentElement'>, lang: UiLang, t: Strings): void {
  doc.documentElement.lang = lang
  for (const [id, text] of [
    ['relay-label', t.page.label],
    ['relay-save', t.page.save],
    ['relay-deploy', t.page.deploy],
    ['mirror-title', t.page.mirror],
  ]) {
    const el = doc.getElementById(id)
    if (el) el.textContent = text
  }
}

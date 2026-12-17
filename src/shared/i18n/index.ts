import de from './locales/de/index.ts'
import en from './locales/en/index.ts'
import es from './locales/es/index.ts'
import ptBR from './locales/pt-BR/index.ts'

/**
 * UI translations shared by the panel and the worker.
 *
 * English is the source catalog: every other locale must define exactly the same keys
 * (enforced by the type checker through `satisfies`, and by tests/i18n.test.ts for placeholders).
 *
 * Messages use `{name}` placeholders. A message with a count is split into plural forms with the
 * suffixes `_one` and `_other` (plus `_zero`/`_two`/`_few`/`_many` where a language needs them,
 * as selected by `Intl.PluralRules`); call it by its base key with a numeric `count` param.
 */

export type Locale = 'en' | 'pt-BR' | 'es' | 'de'

export const SUPPORTED_LOCALES: readonly Locale[] = ['en', 'pt-BR', 'es', 'de']
export const DEFAULT_LOCALE: Locale = 'en'

export type MessageKey = keyof typeof en
type PluralSuffix = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other'
type PluralBase<K> = K extends `${infer Base}_other` ? Base : never
export type TranslationKey = MessageKey | PluralBase<MessageKey>
export type Messages = Record<MessageKey, string>
export type MessageParams = Record<string, string | number>

export const CATALOGS: Record<Locale, Messages> = {
  en,
  'pt-BR': ptBR,
  es,
  de
}

/**
 * Maps a BCP-47 tag (Orca's UI language) to a supported locale: exact match first, then the
 * language alone (any Portuguese variant uses pt-BR), English otherwise.
 */
export function resolveLocale(tag: string | null | undefined): Locale {
  if (typeof tag !== 'string' || !tag.trim()) return DEFAULT_LOCALE
  const normalized = tag.trim().replace(/_/g, '-').toLowerCase()
  const exact = SUPPORTED_LOCALES.find((l) => l.toLowerCase() === normalized)
  if (exact) return exact
  const language = normalized.split('-')[0]
  if (language === 'pt') return 'pt-BR'
  const byLanguage = SUPPORTED_LOCALES.find((l) => l.toLowerCase() === language)
  return byLanguage ?? DEFAULT_LOCALE
}

function interpolate(template: string, params: MessageParams | undefined): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : match
  )
}

export type Translator = (key: TranslationKey, params?: MessageParams) => string

export function createTranslator(locale: Locale): Translator {
  const catalog = CATALOGS[locale]
  const fallback = CATALOGS[DEFAULT_LOCALE]
  const pluralRules = new Intl.PluralRules(locale)
  const lookup = (key: string): string | undefined =>
    (catalog as Record<string, string>)[key] ?? (fallback as Record<string, string>)[key]

  return (key, params) => {
    const direct = lookup(key)
    if (direct !== undefined) return interpolate(direct, params)
    const count = params?.count
    if (typeof count === 'number') {
      const form = pluralRules.select(count) as PluralSuffix
      const plural = lookup(`${key}_${form}`) ?? lookup(`${key}_other`)
      if (plural !== undefined) return interpolate(plural, params)
    }
    return key
  }
}

let currentLocale: Locale = DEFAULT_LOCALE
let currentTranslator: Translator = createTranslator(DEFAULT_LOCALE)

/** Switches the process-wide locale (one per panel frame, one per worker). Returns the resolved locale. */
export function setLocale(tag: string | null | undefined): Locale {
  const next = resolveLocale(tag)
  if (next !== currentLocale) {
    currentLocale = next
    currentTranslator = createTranslator(next)
  }
  return currentLocale
}

export function getLocale(): Locale {
  return currentLocale
}

/** Translates `key` in the current locale. */
export const t: Translator = (key, params) => currentTranslator(key, params)

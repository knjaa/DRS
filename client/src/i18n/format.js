import en from './en.js'
import sr from './sr-Latn.js'

// Engine 422 responses use English sentences rather than per-field error codes.
const fieldMessages = new Map([
  [en.required, 'required'],
  ['Must not be blank.', 'required'],
  [en.invalidCharacters, 'invalidCharacters'],
  ['Must be a valid e-mail address.', 'invalidEmail'],
  ['Must be a date in the form YYYY-MM-DD.', 'invalidDate'],
  ['Must be an existing calendar date.', 'invalidDate'],
  [en.pastDate, 'pastDate'],
  ['Must be one of: male, female, other.', 'chooseOption'],
])
const waterLabels = new Map([
  ['lake', 'waterLake'],
  ['river', 'waterRiver'],
  ['canal', 'waterCanal'],
  ['sea', 'waterSea'],
  ['gravel pit', 'waterPit'],
])
function locale(language, messages) {
  const numbers = new Intl.NumberFormat(language, { maximumSignificantDigits: 17 })
  const plural = new Intl.PluralRules(language)
  const day = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeZone: 'UTC' })
  const dateTime = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' })
  const time = new Intl.DateTimeFormat(language, { timeStyle: 'medium' })
  function t(key, values = {}) {
    if (!key) return ''
    if (key === en.passwordMismatch) return messages.passwordMismatch
    if (typeof key === 'object' && 'server' in key) {
      if (language === 'en' && key.server) return key.server
      const range = /^Must be (\d+) to (\d+) characters long\.$/.exec(key.server)
      if (range) return t('lengthRange', { min: range[1], max: range[2] })
      return t(fieldMessages.get(key.server) ?? 'invalidField')
    }
    if (typeof key === 'object') return t(key.key, key)
    const template = Object.hasOwn(messages, key) ? messages[key] : messages.unexpected
    return template.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '')
  }
  function count(noun, value) {
    const form = plural.select(value)
    const suffix = form === 'one' ? 'One' : form === 'few' ? 'Few' : 'Other'
    return numbers.format(value) + ' ' + t(noun + suffix)
  }
  function option(key) {
    const label = t(key)
    return label.charAt(0).toLocaleUpperCase(language) + label.slice(1)
  }
  return {
    language,
    t,
    count,
    option,
    waterLabel(value) {
      const key = waterLabels.get(value.toLowerCase())
      return language === 'sr-Latn' && key ? t(key) : value
    },
    number: numbers.format,
    dateTime: (value) => dateTime.format(new Date(value)),
    date: (value) => (value ? day.format(new Date(value)) : ''),
    time: time.format,
  }
}

export const locales = { en: locale('en', en), 'sr-Latn': locale('sr-Latn', sr) }

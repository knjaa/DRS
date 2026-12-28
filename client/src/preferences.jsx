import { createContext, useContext, useState, useLayoutEffect } from 'react'
import { readStored } from './storage.js'
import { locales } from './i18n/format.js'

export const ThemeContext = createContext({ theme: 'light' })
export const LanguageContext = createContext(locales.en)
export const useLanguage = () => useContext(LanguageContext)

function usePreference(key, initial, alternative) {
  const [value, setValue] = useState(() =>
    readStored(key) === alternative ? alternative : initial,
  )
  function update(next) {
    if (next !== initial && next !== alternative) return
    setValue(next)
    try {
      localStorage.setItem(key, next)
    } catch {
      // Retain the choice in memory for this visit.
    }
  }
  return [value, update]
}

export function Preferences({ children }) {
  const [theme, setTheme] = usePreference('anglersspot.theme', 'light', 'dark')
  const [language, setLanguage] = usePreference('anglersspot.language', 'en', 'sr-Latn')
  useLayoutEffect(() => {
    document.documentElement.lang = language
    document.documentElement.dataset.theme = theme
  }, [language, theme])
  return (
    <ThemeContext.Provider value={{ theme, setTheme }}>
      <LanguageContext.Provider value={{ ...locales[language], setLanguage }}>
        {children}
      </LanguageContext.Provider>
    </ThemeContext.Provider>
  )
}

export function PreferenceControls() {
  const { theme, setTheme } = useContext(ThemeContext)
  const { t, language, setLanguage } = useLanguage()
  const dark = theme === 'dark'
  return (
    <div className="preferences">
      <select
        aria-label={t('language')}
        value={language}
        onChange={(event) => setLanguage(event.target.value)}
      >
        <option value="en" lang="en">
          English
        </option>
        <option value="sr-Latn" lang="sr-Latn">
          Srpski
        </option>
      </select>
      <button type="button" aria-pressed={dark} onClick={() => setTheme(dark ? 'light' : 'dark')}>
        {t('dark')}
      </button>
    </div>
  )
}

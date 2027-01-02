import { afterEach, expect, it, vi } from 'vitest'
import { render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { Preferences, PreferenceControls } from './preferences.jsx'
import en from './i18n/en.js'
import sr from './i18n/sr-Latn.js'
import { locales } from './i18n/format.js'
import { fakeEngine } from './test/engine.js'
import App from './App.jsx'

vi.mock('socket.io-client', async () => {
  const { fakeSocket } = await import('./test/engine.js')
  return { io: (_url, options) => fakeSocket(options) }
})
const root = document.documentElement
afterEach(() => {
  vi.restoreAllMocks()
  root.lang = 'en'
  delete root.dataset.theme
})
function controls() {
  return render(
    <Preferences>
      <PreferenceControls />
    </Preferences>,
  )
}
it('defaults to English and light without writing storage', () => {
  controls()
  expect(root.lang).toBe('en')
  expect(root.dataset.theme).toBe('light')
  expect(localStorage.getItem('anglersspot.theme')).toBeNull()
  expect(localStorage.getItem('anglersspot.language')).toBeNull()
})
it('persists explicit choices and restores them across visits', async () => {
  const user = userEvent.setup()
  const view = controls()
  await user.click(screen.getByRole('button', { name: 'Dark mode' }))
  await user.selectOptions(screen.getByLabelText('Language'), 'sr-Latn')
  expect(localStorage.getItem('anglersspot.theme')).toBe('dark')
  expect(localStorage.getItem('anglersspot.language')).toBe('sr-Latn')
  view.unmount()
  controls()
  expect(root.lang).toBe('sr-Latn')
  expect(root.dataset.theme).toBe('dark')
  expect(screen.getByLabelText('Jezik')).toHaveValue('sr-Latn')
  const toggle = screen.getByRole('button', { name: 'Tamna tema', pressed: true })
  toggle.focus()
  await user.keyboard('{Enter}')
  expect(localStorage.getItem('anglersspot.theme')).toBe('light')
  expect(toggle).toHaveFocus()
})
it('ignores unrecognized stored preferences', () => {
  localStorage.setItem('anglersspot.theme', 'not-a-theme')
  localStorage.setItem('anglersspot.language', 'ru')
  controls()
  expect(root.lang).toBe('en')
  expect(root.dataset.theme).toBe('light')
})
it('switches in memory if storage is denied', () => {
  const denied = () => {
    throw new DOMException('Denied', 'SecurityError')
  }
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(denied)
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(denied)
  window.location.hash = '#/'
  fakeEngine({})
  render(<App />)
  fireEvent.click(screen.getByText('Dark mode'))
  fireEvent.change(screen.getByLabelText('Language'), { target: { value: 'sr-Latn' } })
  expect(root.lang).toBe('sr-Latn')
  expect(root.dataset.theme).toBe('dark')
})
it('keeps both catalogs complete, including interpolation parameters', () => {
  expect(Object.keys(sr).sort()).toEqual(Object.keys(en).sort())
  const params = (text) => text.match(/\{\w+\}/g)?.sort() ?? []
  for (const key of Object.keys(en)) {
    expect(sr[key].trim()).not.toBe('')
    expect(en[key].trim()).not.toBe('')
    expect(params(sr[key])).toEqual(params(en[key]))
  }
})
it('uses localized fallback text and preserves user input literally', () => {
  const { t } = locales['sr-Latn']
  expect(t('unrecognized')).toBe(sr.unexpected)
  expect(t('constructor')).toBe(sr.unexpected)
  expect(t({ server: 'Must not be blank.' })).toBe(sr.required)
  expect(t({ server: 'unrecognized error' })).toBe(sr.invalidField)
  expect(t('welcome', { name: 'Home {name}' })).toContain('Home {name}')
})
it('formats dates, numbers and counts without changing stored data', () => {
  const locale = locales['sr-Latn']
  expect(locale.waterLabel('Lake')).toBe('Jezero')
  expect(locale.waterLabel('river')).toBe('Reka')
  expect(locale.waterLabel('Lake Perućac')).toBe('Lake Perućac')
  expect(locales.en.waterLabel('river')).toBe('river')
  expect(locale.number(4.25)).toBe('4,25')
  expect(locales.en.number(4.25)).toBe('4.25')
  expect(locale.date('2025-12-15')).toMatch(/15.*(dec|12).*2025/i)
  expect(locale.count('location', 21)).toBe('21 lokacija')
  expect(locale.count('location', 22)).toBe('22 lokacije')
  expect(locale.count('location', 12)).toBe('12 lokacija')
})
it('retranslates visible errors and controls without losing the draft or sending it', async () => {
  window.location.hash = '#/register'
  const engine = fakeEngine({})
  const user = userEvent.setup()
  render(<App />)
  const first = await screen.findByLabelText('First name')
  fireEvent.change(first, { target: { value: 'Home' } })
  await user.selectOptions(screen.getByLabelText('Gender'), 'other')
  await user.click(screen.getByText('Create account'))
  expect(screen.getByLabelText('Last name')).toHaveAccessibleDescription(en.required)
  await user.selectOptions(screen.getByLabelText('Language'), 'sr-Latn')
  expect(screen.getByLabelText('Ime')).toHaveValue('Home')
  expect(screen.getByLabelText('Prezime')).toHaveAccessibleDescription(sr.required)
  expect(screen.getByLabelText('Pol')).toHaveValue('other')
  expect(screen.getByLabelText('Pol')).toHaveDisplayValue('Drugo')
  expect(screen.queryByText(en.required)).toBeNull()
  expect(engine.calls('POST /auth/register')).toHaveLength(0)
})

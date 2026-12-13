import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { validateLogin, validateRegistration } from './validation.js'

const valid = {
  first_name: 'Ana',
  last_name: 'Ivić',
  email: 'Ana@Example.org',
  date_of_birth: '1999-01-09',
  gender: 'female',
  country: 'Serbia',
  street: 'River Lane',
  street_number: '3A',
  password: 'example-only-123',
  password_repeat: 'example-only-123',
}
const errorsWith = (changes) => validateRegistration({ ...valid, ...changes })

describe('validateRegistration', () => {
  beforeEach(() => vi.useFakeTimers({ now: new Date('2026-06-15T23:30:00Z') }))
  afterEach(() => vi.useRealTimers())

  it('accepts valid data', () => {
    expect(validateRegistration(valid)).toEqual({})
  })

  it('requires every field', () => {
    const names = Object.keys(valid)
    const errors = validateRegistration(Object.fromEntries(names.map((name) => [name, ''])))
    expect(Object.keys(errors)).toEqual(names.filter((name) => name !== 'password_repeat'))
  })

  it.each([
    ['first_name', 80],
    ['last_name', 80],
    ['country', 80],
    ['street', 120],
    ['street_number', 20],
  ])('limits %s to %d characters and refuses blanks and control characters', (name, maximum) => {
    expect(errorsWith({ [name]: 'x'.repeat(maximum) })).toEqual({})
    expect(errorsWith({ [name]: '🎣'.repeat(maximum) })).toEqual({}) // characters, not UTF-16 units
    for (const bad of ['x'.repeat(maximum + 1), '   ', 'a\tb', 'a\u0000b', '\ud800']) {
      expect(errorsWith({ [name]: bad })).toHaveProperty(name)
    }
  })

  it.each(['a@b', 'ANA@example.org', `${'x'.repeat(250)}@mail`])('accepts e-mail %s', (email) => {
    expect(errorsWith({ email })).toEqual({})
  })

  it.each(['ana', 'a b@c.org', 'a@b@c', '@b', 'a@', ' a@b', `${'x'.repeat(254)}@b`])(
    'refuses e-mail "%s"',
    (email) => {
      expect(errorsWith({ email })).toHaveProperty('email')
    },
  )

  it.each(['2026-06-14', '2024-02-29', '0001-01-01'])('accepts birth date %s', (date) => {
    expect(errorsWith({ date_of_birth: date })).toEqual({})
  })

  it.each(['2026-06-15', '2027-01-01', '2023-02-29', '0000-01-01', '20000101', '2000-13-01'])(
    'refuses birth date %s',
    (date) => {
      expect(errorsWith({ date_of_birth: date })).toHaveProperty('date_of_birth')
    },
  )

  it('refuses genders outside the contract', () => {
    expect(errorsWith({ gender: 'Female' })).toHaveProperty('gender')
  })

  it('takes passwords of 8 to 128 characters exactly as typed', () => {
    const withPassword = (password) => errorsWith({ password, password_repeat: password })
    for (const good of ['x'.repeat(8), 'x'.repeat(128), '        ']) {
      expect(withPassword(good)).toEqual({})
    }
    for (const bad of ['x'.repeat(7), 'x'.repeat(129)]) {
      expect(withPassword(bad)).toHaveProperty('password')
    }
  })

  it('compares the repeated password', () => {
    expect(errorsWith({ password_repeat: 'other' })).toEqual({
      password_repeat: 'The passwords do not match.',
    })
  })
})

describe('validateLogin', () => {
  it('does not apply the minimum length for new passwords', () => {
    expect(validateLogin({ email: 'a@b', password: 'x' })).toEqual({})
  })

  it('requires both fields', () => {
    expect(Object.keys(validateLogin({ email: '', password: '' }))).toEqual(['email', 'password'])
  })
})

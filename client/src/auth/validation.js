// The Engine's rules for registration and login (engine/app/api/auth.py and common.py), so most
// mistakes are caught before a request. The Engine validates again and its answer prevails.

// Each rule returns an error message, or null for a valid value.
function string(value, minimum, maximum, forbidden) {
  const length = [...value].length // characters, as in Python, not UTF-16 units
  if (length < minimum) return minimum === 1 ? 'This field is required.' : tooShort(minimum)
  if (length > maximum) return `Must be at most ${maximum} characters long.`
  if (forbidden.test(value)) return 'Contains characters that are not allowed.'
  return null
}

const tooShort = (minimum) => `Must be at least ${minimum} characters long.`

const text = (maximum) => (value) =>
  string(value, 1, maximum, /[\p{Cc}\p{Cs}]/u) ??
  (value.trim() === '' ? 'This field is required.' : null)

const password = (minimum) => (value) =>
  value === '' ? 'This field is required.' : string(value, minimum, 128, /\p{Cs}/u)

function email(value) {
  const error = string(value, 1, 255, /[\p{Cc}\p{Cs}]/u)
  if (error) return error
  const valid = /^[^@\s]+@[^@\s]+$/.test(value) && [...value.toLowerCase()].length <= 255
  return valid ? null : 'Enter a valid e-mail address.'
}

/** Today in UTC, the Engine's calendar, as YYYY-MM-DD. */
export const today = () => new Date().toISOString().slice(0, 10)

function birthDate(value) {
  if (value === '') return 'This field is required.'
  const parsed = new Date(`${value}T00:00:00Z`)
  const exists =
    /^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value) &&
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().startsWith(value)
  if (!exists) return 'Enter a valid date.'
  return value < today() ? null : 'Must be before today.'
}

export const GENDERS = ['male', 'female', 'other']

const PROFILE = {
  first_name: text(80),
  last_name: text(80),
  email,
  date_of_birth: birthDate,
  gender: (value) => (GENDERS.includes(value) ? null : 'Choose an option.'),
  country: text(80),
  street: text(120),
  street_number: text(20),
}
export const profileFields = Object.keys(PROFILE)
export const validateProfile = (values) => check(PROFILE, values)
const REGISTRATION = { ...PROFILE, password: password(8) }
const LOGIN = { email, password: password(1) }

function check(rules, values) {
  const errors = {}
  for (const [name, rule] of Object.entries(rules)) {
    const message = rule(values[name])
    if (message) errors[name] = message
  }
  return errors
}

export const validateLogin = (values) => check(LOGIN, values)

export function validateRegistration(values) {
  const errors = check(REGISTRATION, values)
  // Not sent to the Engine. There is no password reset, so a typo would lock the user out.
  if (!errors.password && values.password_repeat !== values.password) {
    errors.password_repeat = 'The passwords do not match.'
  }
  return errors
}

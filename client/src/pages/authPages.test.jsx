// Login and registration forms, through the whole application.
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../App.jsx'
import { deferred, DOWN, fakeEngine, NETWORK_FAILURE, TOKEN, USER } from '../test/engine.js'

vi.mock('socket.io-client', async () => {
  const { fakeSocket } = await import('../test/engine.js')
  return { io: (_url, options) => fakeSocket(options) }
})

const LOGIN = 'POST /auth/login'
const REGISTER = 'POST /auth/register'

let user
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
})
afterEach(() => vi.useRealTimers())

function open(hash, routes) {
  window.location.hash = hash
  const engine = fakeEngine(routes)
  render(<App />)
  return engine
}

describe('login page', () => {
  const submit = () => screen.getByRole('button', { name: /^Sign/ })
  const email = () => screen.getByLabelText('E-mail')
  const password = () => screen.getByLabelText('Password')

  async function signIn(address = 'ana@example.org') {
    await user.clear(email())
    await user.type(email(), address)
    await user.type(password(), 'example-only-123')
    await user.click(submit())
  }

  const locked = (headers) => ({ status: 429, body: { error: 'x', code: 'login_locked' }, headers })

  it('validates before sending and focuses the first invalid field', async () => {
    const engine = open('#/login', {})
    await user.type(email(), 'ana')
    await user.click(submit())

    expect(email()).toBeInvalid()
    expect(email()).toHaveAccessibleDescription('Enter a valid e-mail address.')
    expect(password()).toHaveAccessibleDescription('This field is required.')
    expect(email()).toHaveFocus()
    expect(engine.calls(LOGIN)).toHaveLength(0)

    await user.type(email(), '@example.org')
    expect(email()).not.toHaveAccessibleDescription()
  })

  it.each([
    ['wrong credentials', { status: 401, body: {} }, 'Incorrect e-mail or password.'],
    ['an unavailable service', DOWN, /temporarily unavailable/],
    ['a gateway error', { status: 502, body: 'Bad Gateway' }, /temporarily unavailable/],
    ['a network failure', NETWORK_FAILURE, /Could not reach the server/],
  ])('explains %s', async (_label, answer, message) => {
    open('#/login', { [LOGIN]: answer })
    await signIn()

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(submit()).toBeEnabled()
    expect(localStorage).toHaveLength(0)
  })

  it('counts down Retry-After and then allows another attempt', async () => {
    const engine = open('#/login', { [LOGIN]: locked({ 'retry-after': '900' }) })
    await signIn()

    expect(await screen.findByRole('alert')).toHaveTextContent(/Too many failed attempts/)
    expect(screen.getByRole('timer')).toHaveTextContent(/^(15:00|14:59)$/)
    expect(submit()).toBeDisabled()

    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(screen.getByRole('timer')).toHaveTextContent(/^(14:00|13:5\d)$/)

    await act(() => vi.advanceTimersByTimeAsync(841_000))
    expect(screen.queryByRole('timer')).not.toBeInTheDocument()
    expect(submit()).toBeEnabled()

    engine.routes[LOGIN] = { body: TOKEN }
    engine.routes['GET /users/me'] = { body: USER }
    await user.type(password(), 'example-only-123')
    await user.click(submit())
    await screen.findByRole('heading', { name: 'Find your next fishing spot' })
    expect(screen.getByRole('link', { name: 'Ana reader profile' })).toBeInTheDocument()
  })

  it('locks only the affected e-mail address', async () => {
    open('#/login', { [LOGIN]: locked({ 'retry-after': '900' }) })
    await signIn('Ana@example.org')
    await screen.findByRole('timer')

    await user.clear(email())
    await user.type(email(), 'boris@example.org')
    expect(submit()).toBeEnabled()

    await user.clear(email())
    await user.type(email(), 'ana@EXAMPLE.org')
    expect(submit()).toBeDisabled()
  })

  it('handles 429 without a usable Retry-After', async () => {
    open('#/login', { [LOGIN]: locked({}) })
    await signIn()
    expect(await screen.findByRole('alert')).toHaveTextContent(/try again later/)
    expect(submit()).toBeEnabled()
  })

  it('sends one request for repeated submissions', async () => {
    const answer = deferred()
    const engine = open('#/login', { [LOGIN]: answer.promise })
    await user.type(email(), 'ana@example.org')
    await user.type(password(), 'example-only-123')
    const form = submit().closest('form')
    act(() => {
      // Both before React can render the disabled button.
      form.requestSubmit()
      form.requestSubmit()
    })

    expect(screen.getByRole('button', { name: 'Signing in…' })).toBeDisabled()
    await act(async () => answer.resolve({ status: 401, body: {} }))
    expect(engine.calls(LOGIN)).toHaveLength(1)
  })
})

describe('registration page', () => {
  const REGISTRATION = {
    first_name: 'Ana',
    last_name: 'Ivic',
    email: 'ana@example.org',
    date_of_birth: '1999-01-09',
    gender: 'female',
    country: 'Serbia',
    street: 'River Lane',
    street_number: '3A',
    password: 'example-only-123',
  }
  const LABELS = {
    first_name: 'First name',
    last_name: 'Last name',
    email: 'E-mail',
    date_of_birth: 'Date of birth',
    gender: 'Gender',
    country: 'Country',
    street: 'Street',
    street_number: 'Number',
    password: 'Password',
  }
  const submit = () => screen.getByRole('button', { name: /^Creat/ })
  const invalid = (details) => ({
    status: 422,
    body: { error: 'Invalid.', code: 'validation_error', details },
  })

  async function fillIn(answer) {
    const engine = open('#/register', { [REGISTER]: answer })
    for (const [name, value] of Object.entries(REGISTRATION)) {
      const control = screen.getByLabelText(LABELS[name])
      if (name === 'gender') await user.selectOptions(control, value)
      else await user.type(control, value)
    }
    await user.type(screen.getByLabelText('Repeat password'), REGISTRATION.password)
    return engine
  }

  it('sends exactly the contract fields and continues to login', async () => {
    const engine = await fillIn({ status: 201, body: USER })
    await user.click(submit())

    expect(await screen.findByText(/Your account is ready/)).toBeInTheDocument()
    expect(screen.getByLabelText('E-mail')).toHaveValue('ana@example.org')
    expect(screen.getByLabelText('Password')).toHaveValue('')
    expect(engine.calls(REGISTER)).toHaveLength(1)
    expect(engine.calls(REGISTER)[0].body).toEqual(REGISTRATION)
  })

  it('reports every missing field without a request', async () => {
    const engine = open('#/register', {})
    await user.click(submit())

    for (const label of Object.values(LABELS)) {
      expect(screen.getByLabelText(label)).toHaveAttribute('aria-invalid', 'true')
    }
    expect(screen.getByLabelText('First name')).toHaveFocus()
    expect(engine.calls(REGISTER)).toHaveLength(0)
  })

  it('shows a duplicate e-mail on the e-mail field and keeps the input', async () => {
    await fillIn({ status: 409, body: { error: 'x', code: 'conflict' } })
    await user.click(submit())

    const email = screen.getByLabelText('E-mail')
    await waitFor(() => expect(email).toHaveAccessibleDescription(/already exists/))
    expect(email).toHaveFocus()
    expect(screen.getByLabelText('First name')).toHaveValue('Ana')
  })

  it('shows field errors from the Engine', async () => {
    await fillIn(invalid({ country: ['Must not be blank.', 'Too odd.'] }))
    await user.click(submit())
    const country = screen.getByLabelText('Country')
    await waitFor(() => expect(country).toHaveAccessibleDescription('Must not be blank. Too odd.'))
  })

  it('shows a form error when the Engine names no known field', async () => {
    await fillIn(invalid({ body: ['Must be a JSON object.'] }))
    await user.click(submit())
    expect(await screen.findByRole('alert')).toHaveTextContent(/did not accept/)
  })

  it.each([
    ['an unavailable service', DOWN, /temporarily unavailable/],
    ['a network failure', NETWORK_FAILURE, /Could not reach the server/],
  ])('explains %s', async (_label, answer, message) => {
    await fillIn(answer)
    await user.click(submit())
    expect(await screen.findByRole('alert')).toHaveTextContent(message)
  })

  it('sends one request for repeated submissions', async () => {
    const answer = deferred()
    const engine = await fillIn(answer.promise)
    const form = submit().closest('form')
    act(() => {
      form.requestSubmit()
      form.requestSubmit()
    })
    expect(submit()).toBeDisabled()
    await act(async () => answer.resolve({ status: 201, body: USER }))
    expect(engine.calls(REGISTER)).toHaveLength(1)
  })
})

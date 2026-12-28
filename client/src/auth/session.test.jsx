// The session from start to end, through the whole application.
import { within, act, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../App.jsx'
import { storeToken } from '../api/http.js'
import { socket } from '../api/socket.js'
import {
  deferred,
  DOWN,
  fakeEngine,
  NETWORK_FAILURE,
  TOKEN,
  UNAUTHORIZED,
  USER,
} from '../test/engine.js'

vi.mock('socket.io-client', async () => {
  const { fakeSocket } = await import('../test/engine.js')
  return { io: (_url, options) => fakeSocket(options) }
})

const ME = 'GET /users/me'
const LOGIN = 'POST /auth/login'
const LOGOUT = 'POST /auth/logout'
const ok = (body) => ({ status: 200, body })

const signOutButton = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Account menu' }))
  return within(screen.getByRole('banner')).getByRole('button', { name: 'Sign out' })
}
const signedInAs = (name) => screen.findByRole('link', { name: new RegExp(name) })
const guestLinks = () => screen.findByRole('link', { name: 'Register' })

describe('session', () => {
  let user

  beforeEach(() => {
    window.location.hash = '#/'
    socket.attempts.length = 0
    vi.useFakeTimers({ shouldAdvanceTime: true })
    user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  })

  afterEach(() => vi.useRealTimers())

  it('restores focus on Escape and dismisses account actions on outside clicks', async () => {
    storeToken(TOKEN.access_token, 3600)
    fakeEngine({ [ME]: ok({ ...USER, role: 'author' }) })
    render(<App />)
    const trigger = await screen.findByRole('button', { name: 'Account menu' })
    await user.click(trigger)
    expect(screen.getByRole('link', { name: 'Add fishing location' })).toHaveAttribute(
      'href',
      '#/locations/new',
    )
    await user.tab()
    await user.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    await user.click(trigger)
    await user.click(screen.getByRole('heading', { level: 1 }))
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
  })

  it('toggles mobile navigation and keeps the brand linked home', async () => {
    fakeEngine({})
    render(<App />)
    expect(screen.getByRole('link', { name: 'AnglersSpot' })).toHaveAttribute('href', '#/')
    const trigger = screen.getByRole('button', { name: 'Navigation menu' })
    await user.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    await user.keyboard('{Escape}')
    expect(trigger).toHaveFocus()
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
  })

  async function signIn() {
    await user.type(await screen.findByLabelText('E-mail'), 'ana@example.org')
    await user.type(screen.getByLabelText('Password'), 'example-only-123')
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
  }

  it('starts anonymously without asking for a user', async () => {
    const engine = fakeEngine({})
    render(<App />)

    expect(await guestLinks()).toBeInTheDocument()
    expect(engine.calls(ME)).toHaveLength(0)
    expect(socket.attempts).toEqual([{}])
  })

  it('logs in, loads the user over REST and returns to the requested page', async () => {
    window.location.hash = '#/account'
    const engine = fakeEngine({ [LOGIN]: ok(TOKEN), [ME]: ok(USER) })
    render(<App />)
    expect(await screen.findByText('Sign in to see that page.')).toBeInTheDocument()

    await signIn()

    expect(await screen.findByRole('heading', { name: 'Your account' })).toBeInTheDocument()
    expect(screen.getByText('ana@example.org')).toBeInTheDocument()
    expect(engine.calls(LOGIN)[0].headers).not.toHaveProperty('Authorization')
    expect(engine.calls(ME)[0].headers.Authorization).toBe('Bearer jwt-1')
    expect(socket.attempts).toEqual([{}, { token: 'jwt-1' }])
  })

  it('never logs the password or the token', async () => {
    window.location.hash = '#/login'
    const methods = ['log', 'info', 'debug', 'warn', 'error']
    const logs = methods.map((name) => vi.spyOn(console, name).mockImplementation(() => {}))
    fakeEngine({ [LOGIN]: ok(TOKEN), [ME]: DOWN, [LOGOUT]: DOWN })
    render(<App />)
    await signIn()
    await user.click(await signOutButton())
    await screen.findByText(/could not confirm/)

    const output = JSON.stringify(logs.flatMap((log) => log.mock.calls))
    expect(output).not.toContain('example-only-123')
    expect(output).not.toContain('jwt-1')
    expect(document.body.innerHTML).not.toContain('jwt-1')
  })

  describe('after a reload', () => {
    beforeEach(() => storeToken('jwt-1', 3600))

    it('checks the stored token before showing a protected page', async () => {
      window.location.hash = '#/account'
      const answer = deferred()
      fakeEngine({ [ME]: answer.promise })
      render(<App />)

      expect(screen.getByRole('status')).toHaveTextContent('Checking your session')
      expect(screen.queryByText('Your account')).not.toBeInTheDocument()
      await act(async () => answer.resolve(ok(USER)))

      expect(await screen.findByText('Your account')).toBeInTheDocument()
    })

    it('ends a session the Engine rejects and continues anonymously', async () => {
      window.location.hash = '#/account'
      fakeEngine({ [ME]: UNAUTHORIZED })
      render(<App />)

      expect(await screen.findByText(/session is no longer valid/)).toBeInTheDocument()
      expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeInTheDocument()
      expect(localStorage).toHaveLength(0)
      expect(socket.attempts.at(-1)).toEqual({})
    })

    it.each([
      ['503', DOWN],
      ['a gateway error', { status: 502, body: 'Bad Gateway' }],
      ['a network failure', NETWORK_FAILURE],
      ['a response that is not a user', ok({})],
    ])('keeps the token on %s and recovers on retry', async (_label, failure) => {
      window.location.hash = '#/account'
      const engine = fakeEngine({ [ME]: failure })
      render(<App />)

      expect(await screen.findByText(/can’t check your session/)).toBeInTheDocument()
      expect(localStorage.getItem('token')).toBe('jwt-1')

      engine.routes[ME] = ok(USER)
      await user.click(screen.getByRole('button', { name: 'Try again' }))
      expect(await screen.findByText('Your account')).toBeInTheDocument()
    })

    it('keeps a confirmed user through a later service failure', async () => {
      const engine = fakeEngine({ [ME]: ok(USER) })
      render(<App />)
      await signedInAs('Ana')

      engine.routes[ME] = DOWN
      await act(async () => socket.accept())

      expect(engine.calls(ME)).toHaveLength(2)
      expect(await signedInAs('Ana')).toBeInTheDocument()
    })
  })

  describe('expiry', () => {
    it('ends the session 60 minutes after login', async () => {
      window.location.hash = '#/login'
      fakeEngine({ [LOGIN]: ok(TOKEN), [ME]: ok(USER) })
      render(<App />)
      await signIn()
      await signedInAs('Ana')

      await act(() => vi.advanceTimersByTimeAsync(3590 * 1000))
      expect(localStorage.getItem('token')).toBe('jwt-1')

      await act(() => vi.advanceTimersByTimeAsync(10 * 1000))
      expect(await screen.findByText(/expired after 60 minutes/)).toBeInTheDocument()
      expect(localStorage).toHaveLength(0)
      expect(socket.attempts.at(-1)).toEqual({})
    })

    it('counts the time before a reload', async () => {
      storeToken('jwt-1', 5)
      fakeEngine({ [ME]: ok(USER) })
      render(<App />)
      await signedInAs('Ana')

      await act(() => vi.advanceTimersByTimeAsync(5000))
      expect(await guestLinks()).toBeInTheDocument()
    })
  })

  describe('logout', () => {
    beforeEach(() => storeToken('jwt-1', 3600))

    it('revokes the token and reconnects the socket anonymously', async () => {
      const engine = fakeEngine({ [ME]: ok(USER), [LOGOUT]: { status: 204 } })
      render(<App />)
      await user.click(await signOutButton())

      expect(await guestLinks()).toBeInTheDocument()
      expect(engine.calls(LOGOUT)).toHaveLength(1)
      expect(engine.calls(LOGOUT)[0].headers.Authorization).toBe('Bearer jwt-1')
      expect(socket.attempts).toEqual([{ token: 'jwt-1' }, {}])
      expect(localStorage).toHaveLength(0)
      expect(screen.queryByText(/could not confirm/)).not.toBeInTheDocument()
    })

    it.each([
      ['503', DOWN],
      ['a network failure', NETWORK_FAILURE],
    ])('signs out locally on %s and says revocation is unconfirmed', async (_label, failure) => {
      fakeEngine({ [ME]: ok(USER), [LOGOUT]: failure })
      render(<App />)
      await user.click(await signOutButton())

      expect(await screen.findByText(/server could not confirm it/)).toBeInTheDocument()
      expect(await guestLinks()).toBeInTheDocument()
      expect(localStorage).toHaveLength(0)
      await user.click(screen.getByRole('button', { name: 'Dismiss' }))
      expect(screen.queryByText(/server could not confirm it/)).not.toBeInTheDocument()
    })

    it('treats 401 as confirmation that the token is unusable', async () => {
      fakeEngine({ [ME]: ok(USER), [LOGOUT]: UNAUTHORIZED })
      render(<App />)
      await user.click(await signOutButton())

      await guestLinks()
      await act(() => vi.advanceTimersByTimeAsync(100))
      expect(screen.queryByText(/server could not confirm it/)).not.toBeInTheDocument()
    })
  })

  describe('stale answers', () => {
    it('does not restore a session from a user request answered after logout', async () => {
      storeToken('jwt-1', 3600)
      const engine = fakeEngine({ [ME]: ok(USER), [LOGOUT]: { status: 204 } })
      render(<App />)
      await signedInAs('Ana')
      const late = deferred()
      engine.routes[ME] = late.promise
      await act(async () => socket.accept())
      expect(engine.calls(ME)).toHaveLength(2)

      await user.click(await signOutButton())
      await act(async () => late.resolve(ok(USER)))

      expect(await guestLinks()).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Sign out' })).not.toBeInTheDocument()
      expect(localStorage).toHaveLength(0)
    })

    it('does not end a new session because of a 401 for the previous token', async () => {
      storeToken('jwt-0', 3600)
      const engine = fakeEngine({
        [ME]: ok(USER),
        [LOGIN]: ok(TOKEN),
        [LOGOUT]: { status: 204 },
      })
      render(<App />)
      await signedInAs('Ana')
      const late = deferred()
      engine.routes[ME] = late.promise
      await act(async () => socket.accept())
      await user.click(await signOutButton())
      engine.routes[ME] = ok(USER)
      await user.click((await screen.findAllByRole('link', { name: 'Sign in' }))[0])
      await signIn()
      await signedInAs('Ana')

      await act(async () => late.resolve(UNAUTHORIZED))

      expect(await signedInAs('Ana')).toBeInTheDocument()
      expect(localStorage.getItem('token')).toBe('jwt-1')
    })

    it('ignores a login answered after another tab signed in', async () => {
      window.location.hash = '#/login'
      const late = deferred()
      fakeEngine({ [LOGIN]: late.promise, [ME]: ok({ ...USER, first_name: 'Boris' }) })
      render(<App />)
      await signIn()

      storeToken('jwt-other-tab', 3600)
      act(() => window.dispatchEvent(new StorageEvent('storage', { key: 'token' })))
      await signedInAs('Boris')
      await act(async () => late.resolve(ok(TOKEN)))

      expect(localStorage.getItem('token')).toBe('jwt-other-tab')
      expect(await signedInAs('Boris')).toBeInTheDocument()
    })

    it('keeps the newest user when answers arrive out of order', async () => {
      storeToken('jwt-1', 3600)
      const slow = deferred()
      const engine = fakeEngine({ [ME]: slow.promise })
      render(<App />)
      engine.routes[ME] = ok({ ...USER, role: 'author' })
      await act(async () => socket.accept())
      expect(await signedInAs('author')).toBeInTheDocument()

      await act(async () => slow.resolve(ok(USER)))
      expect(await signedInAs('author')).toBeInTheDocument()
    })
  })

  it('signs out when another tab does', async () => {
    storeToken('jwt-1', 3600)
    fakeEngine({ [ME]: ok(USER) })
    render(<App />)
    await signedInAs('Ana')

    localStorage.clear()
    act(() => window.dispatchEvent(new StorageEvent('storage', { key: null })))

    expect(await guestLinks()).toBeInTheDocument()
    expect(screen.getByText(/Your session has ended/)).toBeInTheDocument()
    expect(socket.attempts.at(-1)).toEqual({})
  })

  describe('Socket.IO', () => {
    beforeEach(() => storeToken('jwt-1', 3600))

    it('reads the new role after the Engine closed the socket for a role change', async () => {
      const engine = fakeEngine({ [ME]: ok(USER) })
      render(<App />)
      await act(async () => socket.accept())
      await signedInAs('reader')

      engine.routes[ME] = ok({ ...USER, role: 'author' })
      await act(async () => socket.kick())
      await act(async () => socket.accept())

      expect(await signedInAs('author')).toBeInTheDocument()
    })

    it('ends the session when the socket is refused and REST rejects the token too', async () => {
      const engine = fakeEngine({ [ME]: ok(USER) })
      render(<App />)
      await signedInAs('Ana')

      engine.routes[ME] = UNAUTHORIZED
      await act(async () => socket.refuse('unauthorized'))
      expect(await screen.findByText(/session is no longer valid/)).toBeInTheDocument()

      await act(() => vi.advanceTimersByTimeAsync(120_000))
      expect(socket.attempts).toEqual([{ token: 'jwt-1' }, {}])
    })

    it('backs off when the socket keeps being refused although REST accepts the token', async () => {
      fakeEngine({ [ME]: ok(USER) })
      render(<App />)
      await signedInAs('Ana')

      for (let second = 0; second < 60; second += 1) {
        if (socket.active) await act(async () => socket.refuse('unauthorized'))
        await act(() => vi.advanceTimersByTimeAsync(1000))
      }

      expect(socket.attempts.length).toBeGreaterThan(3)
      expect(socket.attempts.length).toBeLessThan(10)
      expect(await signedInAs('Ana')).toBeInTheDocument()
    })

    it('removes its listeners, timers and connection on unmount', async () => {
      const count = () => ['system:hello', 'connect_error'].map((e) => socket.listeners(e).length)
      const before = count()
      const engine = fakeEngine({ [ME]: ok(USER) })
      const { unmount } = render(<App />)
      await act(async () => socket.accept())
      await signedInAs('Ana')
      unmount()
      const requests = engine.calls(ME).length

      expect(count()).toEqual(before)
      expect(socket.active).toBe(false)
      window.dispatchEvent(new StorageEvent('storage', { key: 'token' }))
      await vi.advanceTimersByTimeAsync(2 * 3600 * 1000)
      expect(localStorage.getItem('token')).toBe('jwt-1')
      expect(engine.calls(ME)).toHaveLength(requests)
      expect(socket.attempts).toHaveLength(1)
    })
  })
})

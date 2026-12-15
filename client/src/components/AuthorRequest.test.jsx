import { act, render, screen, fireEvent } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { it, expect, vi } from 'vitest'
import App from '../App.jsx'
import { storeToken, TOKEN_KEY, getToken } from '../api/http.js'
import { USER, NETWORK_FAILURE, fakeEngine, deferred } from '../test/engine.js'

vi.mock('socket.io-client', async () => {
  const { fakeSocket } = await import('../test/engine.js')
  return { io: (_url, options) => fakeSocket(options) }
})

const me = 'GET /users/me'
const list = 'GET /role-requests/me?page=1&page_size=1'
const post = 'POST /role-requests'
const pending = {
  id: 1,
  user_id: USER.id,
  status: 'pending',
  created_at: USER.created_at,
  decided_at: null,
  rejection_reason: null,
}
const approved = { ...pending, status: 'approved', decided_at: USER.created_at }
const rejected = { ...approved, status: 'rejected', rejection_reason: 'Provide more experience.' }
const history = (...items) => ({ body: { items, total: items.length, page: 1, page_size: 1 } })
const created = { status: 201, body: pending }
const trigger = () => screen.queryByRole('button', { name: 'Request author access' })
async function setup(answer = history(), role = 'reader') {
  window.location.hash = '#/account'
  storeToken('test-session', 3600)
  const engine = fakeEngine({ [me]: { body: { ...USER, role } }, [list]: answer, [post]: created })
  const user = userEvent.setup()
  render(<App />)
  await screen.findByText(USER.email)
  const check = () => user.click(screen.getByText('Check request status'))
  return { engine, user, check }
}
async function confirm(user) {
  const dialog = document.querySelector('dialog')
  dialog.showModal = () => dialog.setAttribute('open', '')
  dialog.close = () => dialog.removeAttribute('open')
  await user.click(trigger())
  return screen.getByRole('button', { name: 'Send request' })
}

it.each(['admin', 'author'])('hides reader actions from %s', async (role) => {
  const { engine } = await setup(history(), role)
  expect(screen.queryByText('Author access')).toBeNull()
  expect(engine.calls(list)).toHaveLength(0)
})

it('requires confirmation, sends no body and blocks duplicate submissions', async () => {
  const { engine, user, check } = await setup()
  expect(trigger()).toBeNull()
  await check()
  expect(screen.getByText(/no author requests/)).toBeVisible()
  await confirm(user)
  await user.click(screen.getByText('Cancel'))
  expect(engine.calls(post)).toHaveLength(0)
  const wait = deferred()
  engine.routes[post] = wait.promise
  const send = await confirm(user)
  act(() => {
    send.click()
    send.click()
  })
  expect(screen.getByText(/Sending request/)).toBeVisible()
  await check()
  expect(engine.calls(list)).toHaveLength(1)
  expect(engine.calls(post)).toHaveLength(1)
  expect(engine.calls(post)[0].body).toBeUndefined()
  expect(fetch).toHaveBeenCalledWith(
    '/api/role-requests',
    expect.objectContaining({ redirect: 'error' }),
  )
  expect(engine.calls(post)[0].headers.Authorization).toBe('Bearer test-session')
  wait.resolve(created)
  expect(await screen.findByText(/Request submitted/)).toBeVisible()
  expect(trigger()).toBeNull()
  expect(screen.getByText('reader profile')).toBeVisible()
})

it('shows pending status and permits a new request only after rejection', async () => {
  const { engine, check } = await setup(history(pending))
  await check()
  expect(screen.getByText('pending')).toBeVisible()
  expect(trigger()).toBeNull()
  engine.routes[list] = history(rejected)
  await check()
  expect(screen.getByText(/Provide more experience/)).toBeVisible()
  expect(trigger()).toBeVisible()
})

it('uses the refreshed database role rather than the approval status', async () => {
  const { engine, check } = await setup(history(approved))
  await check()
  expect(screen.getByText('approved')).toBeVisible()
  expect(screen.getByText('reader profile')).toBeVisible()
  expect(trigger()).toBeNull()
  engine.routes[me] = { body: { ...USER, role: 'author' } }
  await check()
  expect(await screen.findByText('author profile')).toBeVisible()
  expect(screen.queryByText('Author access')).toBeNull()
})

it.each([
  NETWORK_FAILURE,
  { status: 404 },
  history({ ...pending, user_id: 11 }),
  history({ ...pending, created_at: '2026-02-30T12:01:00Z' }),
  history({ ...pending, created_at: '2026-01-10T14:15Z' }),
  history({ ...rejected, decided_at: '2025-01-01T00:00:00Z' }),
  history({ ...rejected, rejection_reason: '' }),
  { body: { ...history().body, total: 1 } },
  history({ ...pending, id: 2147483648 }),
  { body: { ...history(pending).body, total: 2147483648 } },
])('fails closed on unavailable or inconsistent history %#', async (answer) => {
  const { check } = await setup(answer)
  await check()
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(trigger()).toBeNull()
})

it.each([
  [{ status: 409 }, /already pending/],
  [{ status: 405 }, /unavailable/],
  [NETWORK_FAILURE, /not confirmed/],
  [{ status: 201, body: approved }, /not confirmed/],
  [{ status: 200, body: pending }, /not confirmed/],
  [{ status: 201, body: { ...pending, user_id: 10 } }, /not confirmed/],
])('does not claim success for an unconfirmed write %#', async (answer, message) => {
  const { engine, user, check } = await setup()
  await check()
  engine.routes[post] = answer
  await user.click(await confirm(user))
  expect(await screen.findByRole('alert')).toHaveTextContent(message)
  expect(trigger()).toBeNull()
  expect(engine.calls(post)).toHaveLength(1)
})

it('rechecks permissions after a forbidden write', async () => {
  const { engine, user, check } = await setup()
  await check()
  engine.routes[post] = { status: 403 }
  engine.routes[me] = { body: { ...USER, role: 'author' } }
  await user.click(await confirm(user))
  expect(await screen.findByText('author profile')).toBeVisible()
})
it('ends an invalid session', async () => {
  const { check } = await setup({ status: 401 })
  await check()
  expect(await screen.findByLabelText('Password')).toBeVisible()
  expect(getToken()).toBeNull()
})
it('blocks a write when another tab replaced the token', async () => {
  const { engine, user, check } = await setup()
  await check()
  const send = await confirm(user)
  storeToken('new', 3600)
  await user.click(send)
  expect(engine.calls(post)).toHaveLength(0)
  expect(screen.getByRole('alert')).toHaveTextContent('session changed')
})
it('ignores late decisions after switching accounts', async () => {
  const wait = deferred()
  const { engine, check } = await setup(wait.promise)
  await check()
  engine.routes[me] = { body: { ...USER, id: 9, first_name: 'Other' } }
  storeToken('new', 3600)
  fireEvent(window, new StorageEvent('storage', { key: TOKEN_KEY }))
  await screen.findByText('Other Ivic')
  await act(async () => wait.resolve(history(rejected)))
  expect(screen.queryByText(/Provide more experience/)).toBeNull()
  expect(trigger()).toBeNull()
})

it('ignores a late submission after signing back into the same account', async () => {
  const wait = deferred()
  const { engine, check, user } = await setup()
  await check()
  engine.routes[post] = wait.promise
  await user.click(await confirm(user))
  storeToken('new', 3600)
  fireEvent(window, new StorageEvent('storage', { key: TOKEN_KEY }))
  await screen.findByText('Check request status')
  await act(async () => wait.resolve(created))
  expect(screen.queryByText(/Request submitted/)).toBeNull()
  expect(trigger()).toBeNull()
})

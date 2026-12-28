import { act, render, screen, fireEvent, within, waitFor } from '@testing-library/react'
import { socket } from '../api/socket.js'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import App from '../App.jsx'
import { storeToken, TOKEN_KEY } from '../api/http.js'
import { fakeEngine, USER, NETWORK_FAILURE, deferred } from '../test/engine.js'

vi.mock('socket.io-client', async () => {
  const { fakeSocket } = await import('../test/engine.js')
  return { io: (_url, options) => fakeSocket(options) }
})

const me = 'GET /users/me'
const query = (page = 1, status = 'pending') =>
  'GET /role-requests?page=' + page + '&page_size=20' + (status ? '&status=' + status : '')
const patch = 'PATCH /role-requests/22'
const pending = {
  id: 22,
  user_id: 42,
  created_at: USER.created_at,
  status: 'pending',
  decided_at: null,
  rejection_reason: null,
}
const approved = { ...pending, status: 'approved', decided_at: '2026-10-02T12:00:00Z' }
const rejected = { ...approved, status: 'rejected', rejection_reason: 'Missing details' }
const page = (items, total = items.length, number = 1) => ({
  body: { items, total, page: number, page_size: 20 },
})
function setup(answer = page([pending]), role = 'admin') {
  window.location.hash = '#/admin/role-requests'
  if (role) storeToken('test-session', 3600)
  const engine = fakeEngine({ [me]: { body: { ...USER, role } }, [query()]: answer })
  const user = userEvent.setup()
  const { unmount } = render(<App />)
  return { user, engine, unmount }
}
async function dialog(user, action) {
  const trigger = await screen.findByRole('button', { name: action })
  const modal = trigger.nextElementSibling
  modal.showModal = () => modal.setAttribute('open', '')
  modal.close = () => modal.removeAttribute('open')
  await user.click(trigger)
  return within(screen.getByRole('dialog'))
}
it.each(['reader', 'author', null])('protects the admin route from %s', async (role) => {
  const { engine } = setup(undefined, role)
  if (role) await screen.findByText(/access to this page/)
  else await screen.findByLabelText('Password')
  expect(screen.queryByText('Role requests')).toBeNull()
  expect(engine.calls(query())).toHaveLength(0)
})
it('paginates and resets the page when the status changes', async () => {
  const { engine, user } = setup(
    page(
      Array.from({ length: 20 }, (_, i) => ({ ...pending, id: 22 + i })),
      21,
    ),
  )
  engine.routes[query(2)] = page([{ ...pending, id: 45 }], 21, 2)
  engine.routes[query(1, 'rejected')] = page([rejected])
  await user.click(await screen.findByText('Next'))
  expect(await screen.findByText('Request #45')).toBeVisible()
  expect(screen.getByText('Next')).toBeDisabled()
  await user.selectOptions(screen.getByLabelText('Request status'), 'rejected')
  expect(await screen.findByText('Reason: Missing details')).toBeVisible()
  expect(screen.queryByText('Approve')).toBeNull()
})
it('confirms approval once and refreshes the pending list', async () => {
  const { engine, user } = setup()
  const wait = deferred()
  engine.routes[patch] = wait.promise
  const modal = await dialog(user, 'Approve')
  expect(screen.getByText('Role requests')).toBeVisible()
  const button = modal.getByText('Confirm approval')
  act(() => {
    button.click()
    button.click()
  })
  expect(engine.calls(patch)).toHaveLength(1)
  expect(fetch).toHaveBeenCalledWith(
    '/api/role-requests/22',
    expect.objectContaining({ redirect: 'error' }),
  )
  expect(engine.calls(patch)[0].body).toEqual({ status: 'approved' })
  expect(screen.queryByText('Request #22 approved.')).toBeNull()
  engine.routes[query()] = page([])
  wait.resolve({ body: approved })
  expect(await screen.findByText('Request #22 approved.')).toBeVisible()
  expect(await screen.findByText(/No requests/)).toBeVisible()
})
it('requires a nonblank reason and displays the validated rejection', async () => {
  const { engine, user } = setup()
  engine.routes[query(1, '')] = page([pending])
  engine.routes[patch] = { body: rejected }
  await screen.findByText('Request #22')
  await user.selectOptions(screen.getByLabelText('Request status'), '')
  const modal = await dialog(user, 'Reject')
  const send = modal.getByText('Confirm rejection')
  const input = modal.getByLabelText('Rejection reason')
  expect(send).toBeDisabled()
  fireEvent.change(input, { target: { value: '   ' } })
  expect(send).toBeDisabled()
  expect(engine.calls(patch)).toHaveLength(0)
  fireEvent.change(input, { target: { value: ' Missing details ' } })
  await user.click(send)
  expect(engine.calls(patch)[0].body).toEqual({
    status: 'rejected',
    rejection_reason: 'Missing details',
  })
  expect(await screen.findByText('Reason: Missing details')).toBeVisible()
  expect(screen.queryByText('Approve')).toBeNull()
})
it.each([
  { status: 404 },
  NETWORK_FAILURE,
  page([approved]),
  page([], 1),
  page([pending, { ...pending, id: 23, created_at: '2026-10-02T10:00:00Z' }]),
  page([{ ...pending, user_id: null }]),
])('fails closed for unavailable or invalid lists %#', async (answer) => {
  setup(answer)
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.queryByText('Approve')).toBeNull()
})
it.each([
  [{ status: 409 }, /already processed/],
  [{ status: 404 }, /unavailable/],
  [NETWORK_FAILURE, /not confirmed/],
  [{ body: { ...approved, user_id: 1 } }, /not confirmed/],
  [{ body: rejected }, /not confirmed/],
  [{ status: 202, body: approved }, /not confirmed/],
])('prevents repeated decisions after failure %#', async (answer, expected) => {
  const { engine, user } = setup()
  engine.routes[patch] = answer
  await user.click((await dialog(user, 'Approve')).getByText('Confirm approval'))
  expect(await screen.findByRole('alert')).toHaveTextContent(expected)
  expect(screen.getByText('Approve')).toBeDisabled()
  expect(screen.queryByText('Request #22 approved.')).toBeNull()
})
it('refreshes permissions after a 403', async () => {
  const { engine, user } = setup()
  const modal = await dialog(user, 'Approve')
  engine.routes[patch] = { status: 403 }
  engine.routes[me] = { body: USER }
  await user.click(modal.getByText('Confirm approval'))
  expect(await screen.findByText(/access to this page/)).toBeVisible()
  expect(screen.queryByText('Role requests')).toBeNull()
})
it('ignores stale list responses after filter changes', async () => {
  const wait = deferred()
  const { engine, user } = setup(wait.promise)
  engine.routes[query(1, 'approved')] = page([approved])
  await user.selectOptions(await screen.findByLabelText('Request status'), 'approved')
  await screen.findByText('Request #22')
  await act(async () => wait.resolve(page([pending])))
  expect(screen.queryByText('Approve')).toBeNull()
})
it('isolates late responses from a new administrator session', async () => {
  const { engine, user } = setup()
  const wait = deferred()
  engine.routes[patch] = wait.promise
  await user.click((await dialog(user, 'Approve')).getByText('Confirm approval'))
  engine.routes[me] = { body: { ...USER, id: 12, role: 'admin' } }
  engine.routes[query()] = page([])
  storeToken('different-session', 3600)
  fireEvent(window, new StorageEvent('storage', { key: TOKEN_KEY }))
  await screen.findByText(/No requests/)
  await act(async () => wait.resolve({ body: approved }))
  expect(screen.queryByText('Request #22 approved.')).toBeNull()
})

const event = 'role_request:new'
const notify = (id) => socket.fire(event, { id })
const flushBatch = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 160))
  })
async function connectedAdmin() {
  socket.connected = true
  const session = setup()
  await screen.findByText('1 pending')
  return session
}

it('coalesces bursts and uses only REST data even when the notified request is gone', async () => {
  const { engine } = await connectedAdmin()
  engine.routes[query()] = page([{ ...pending, id: 33 }, pending])
  act(() => {
    notify(1)
    notify(1)
    notify(2147483647)
  })
  expect(await screen.findByText('2 pending')).toBeVisible()
  expect(screen.getByText('Request #33')).toBeVisible()
  expect(screen.queryByText('Request #1')).toBeNull()
  act(() => notify(1))
  await flushBatch()
  expect(engine.calls(query())).toHaveLength(2)
})

it('rejects malformed payloads, extra arguments and out-of-range IDs', async () => {
  const { engine } = await connectedAdmin()
  act(() => {
    for (const value of [
      null,
      [],
      true,
      {},
      22,
      { id: 1, status: 'pending' },
      { id: '1' },
      { id: 0 },
      { id: -1 },
      { id: 1.5 },
      { id: 2147483648 },
    ]) {
      socket.fire(event, value)
    }
    socket.fire(event, { id: 1 }, 2)
  })
  await flushBatch()
  expect(engine.calls(query())).toHaveLength(1)
})

it('runs one trailing read for new events during a fetch', async () => {
  const { engine } = await connectedAdmin()
  const wait = deferred()
  engine.routes[query()] = wait.promise
  act(() => notify(23))
  await waitFor(() => expect(engine.calls(query())).toHaveLength(2))
  act(() => {
    notify(24)
    notify(25)
  })
  engine.routes[query()] = page([])
  await act(async () => wait.resolve(page([pending])))
  expect(await screen.findByText('0 pending')).toBeVisible()
  expect(engine.calls(query())).toHaveLength(3)
})

it('restores a disconnected list after reconnect and handles unavailable REST', async () => {
  const { engine } = await connectedAdmin()
  act(() => {
    socket.connected = false
    socket.fire('disconnect', 'transport close')
    notify(23)
  })
  expect(screen.getByText(/Live updates paused/)).toBeVisible()
  engine.routes[query()] = { status: 404 }
  act(() => {
    socket.connected = true
    socket.fire('connect')
  })
  expect(await screen.findByText('Count unavailable')).toBeVisible()
  expect(screen.getByRole('alert')).toHaveTextContent(/unavailable/)
  engine.routes[query()] = page([])
  act(() => socket.fire('connect'))
  expect(await screen.findByText('0 pending')).toBeVisible()
  expect(screen.queryByText(/Live updates paused/)).toBeNull()
  expect(socket.listeners(event)).toHaveLength(1)
})

it('keeps the selected filter and refreshes pending requests in the background', async () => {
  const { engine, user } = await connectedAdmin()
  engine.routes[query(1, 'approved')] = page([approved])
  await user.selectOptions(screen.getByLabelText('Request status'), 'approved')
  await screen.findByText('approved')
  engine.routes[query()] = page([])
  act(() => notify(23))
  await screen.findByText('0 pending')
  expect(screen.getByLabelText('Request status')).toHaveValue('approved')
  expect(engine.calls(query(1, 'approved'))).toHaveLength(2)
})

it('waits for a decision to finish and never replays the write', async () => {
  const { engine, user } = await connectedAdmin()
  const wait = deferred()
  engine.routes[patch] = wait.promise
  await user.click((await dialog(user, 'Approve')).getByText('Confirm approval'))
  act(() => notify(23))
  await flushBatch()
  expect(engine.calls(query())).toHaveLength(1)
  engine.routes[query()] = page([])
  await act(async () => wait.resolve({ body: approved }))
  await screen.findByText('0 pending')
  expect(engine.calls(patch)).toHaveLength(1)
})

it('keeps an uncertain decision locked across live updates until manual reload', async () => {
  const { engine, user } = await connectedAdmin()
  engine.routes[patch] = NETWORK_FAILURE
  await user.click((await dialog(user, 'Approve')).getByText('Confirm approval'))
  await screen.findByRole('alert')
  engine.routes[query()] = page([{ ...pending, id: 23 }, pending])
  act(() => notify(23))
  await screen.findByText('Request #23')
  expect(screen.getByRole('alert')).toHaveTextContent(/not confirmed/)
  for (const button of screen.getAllByText('Approve')) expect(button).toBeDisabled()
  await user.click(screen.getByText('Reload'))
  await screen.findByText('Request #22')
  expect(screen.queryByRole('alert')).toBeNull()
  expect(engine.calls(patch)).toHaveLength(1)
})

it('returns to the last available page after concurrent decisions', async () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ ...pending, id: 200 - i }))
  const { engine, user } = setup(page(items, 41))
  engine.routes[query(2)] = page(
    items.map((row) => ({ ...row, id: row.id - 20 })),
    41,
    2,
  )
  await user.click(await screen.findByText('Next'))
  await screen.findByText('Page 2 of 3')
  engine.routes[query(3)] = page([], 21, 3)
  engine.routes[query(2)] = page([pending], 21, 2)
  await user.click(screen.getByText('Next'))
  expect(await screen.findByText('Page 2 of 2')).toBeVisible()
  expect(screen.getByText('Request #22')).toBeVisible()
})

it('removes subscriptions and pending work on unmount', async () => {
  const { engine, unmount } = await connectedAdmin()
  act(() => notify(23))
  unmount()
  expect(socket.listeners(event)).toHaveLength(0)
  await flushBatch()
  expect(engine.calls(query())).toHaveLength(1)
})

it('updates the accessible header outside the request page using the shared socket', async () => {
  const { engine, user } = await connectedAdmin()
  await user.click(screen.getByText('Home'))
  expect(screen.queryByText('Request #22')).toBeNull()
  const connections = socket.attempts.length
  engine.routes[query()] = page([{ ...pending, id: 23 }, pending])
  act(() => notify(23))
  const badge = await screen.findByText('2 pending')
  expect(badge.closest('[role="status"]')).toHaveAttribute('aria-live', 'polite')
  expect(socket.attempts).toHaveLength(connections)
  expect(socket.listeners(event)).toHaveLength(1)
})

it('clears notifications and listeners on logout', async () => {
  const { engine, user } = await connectedAdmin()
  engine.routes['POST /auth/logout'] = { status: 204 }
  await user.click(screen.getByRole('button', { name: 'Account menu' }))
  await user.click(screen.getByText('Sign out'))
  expect(socket.listeners(event)).toHaveLength(0)
  expect(screen.queryByText('1 pending')).toBeNull()
})

it('closes the admin view on a denied refresh and removes listeners after demotion', async () => {
  const { engine } = await connectedAdmin()
  engine.routes[query()] = { status: 403 }
  engine.routes[me] = { body: USER }
  act(() => notify(23))
  await screen.findByText(/access to this page/)
  expect(socket.listeners(event)).toHaveLength(0)
  expect(screen.queryByText('1 pending')).toBeNull()
})

it('isolates pending counts and duplicate IDs across administrator sessions', async () => {
  const { engine } = await connectedAdmin()
  const wait = deferred()
  engine.routes[query()] = wait.promise
  act(() => notify(23))
  await waitFor(() => expect(engine.calls(query())).toHaveLength(2))
  engine.routes[me] = { body: { ...USER, role: 'admin', id: 12 } }
  engine.routes[query()] = page([])
  storeToken('new-session', 3600)
  fireEvent(window, new StorageEvent('storage', { key: TOKEN_KEY }))
  await screen.findByText('0 pending')
  await act(async () => wait.resolve(page([pending])))
  expect(screen.queryByText('1 pending')).toBeNull()
  engine.routes[query()] = page([pending])
  act(() => {
    socket.connected = true
    notify(23)
  })
  expect(await screen.findByText('1 pending')).toBeVisible()
  expect(socket.listeners(event)).toHaveLength(1)
})

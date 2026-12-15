import { act, render, screen, fireEvent, within } from '@testing-library/react'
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
const list = 'GET /users?page=1&page_size=20'
const next = 'GET /users?page=2&page_size=20'
const remove = 'DELETE /users/42'
const target = {
  id: 42,
  first_name: 'Test',
  last_name: 'Author',
  email: 'test@example.org',
  role: 'author',
  avatar_url: null,
  created_at: USER.created_at,
}
const page = (items, total = items.length, number = 1) => ({
  body: { items, total, page: number, page_size: 20 },
})

function setup(answer = page([target]), role = 'admin') {
  window.location.hash = '#/admin/users'
  if (role) storeToken('session', 3600)
  const engine = fakeEngine({ [me]: { body: { ...USER, role } }, [list]: answer })
  render(<App />)
  return { engine, user: userEvent.setup() }
}
async function dialog(user) {
  const trigger = await screen.findByText('Delete #42')
  const modal = trigger.nextElementSibling
  modal.showModal = () => modal.setAttribute('open', '')
  modal.close = () => modal.removeAttribute('open')
  await user.click(trigger)
  return within(screen.getByRole('dialog'))
}

it.each(['reader', 'author', null])('blocks access for %s', async (role) => {
  const { engine } = setup(undefined, role)
  if (role) await screen.findByText(/access to this page/)
  else await screen.findByLabelText('Password')
  expect(screen.queryByText('Users')).toBeNull()
  expect(engine.calls(list)).toHaveLength(0)
})
it('withholds deletion for self and other administrators', async () => {
  setup(
    page([
      { ...target, id: USER.id, role: 'reader' },
      { ...target, role: 'admin' },
    ]),
  )
  expect(await screen.findByText(/Your account ·/)).toBeVisible()
  expect(screen.getByText(/Administrator account ·/)).toBeVisible()
  expect(screen.queryByRole('button', { name: /Delete/ })).toBeNull()
})
it('identifies the account and allows cancellation', async () => {
  const { engine, user } = setup()
  const modal = await dialog(user)
  expect(screen.getByText('Users')).toBeVisible()
  expect(modal.getByText('Delete account #42?')).toBeVisible()
  expect(modal.getByText('Test Author')).toBeVisible()
  expect(modal.getByText(target.email)).toBeVisible()
  await user.click(modal.getByText('Cancel'))
  expect(engine.calls(remove)).toHaveLength(0)
  expect(screen.getByText('Delete #42')).toBeEnabled()
})
it('waits for one confirmed deletion and returns to the previous page', async () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ ...target, id: i + 1, role: 'reader' }))
  const { engine, user } = setup(page(rows, 21))
  engine.routes[next] = page([target], 21, 2)
  await user.click(await screen.findByText('Next'))
  const wait = deferred()
  engine.routes[remove] = wait.promise
  const button = (await dialog(user)).getByText('Delete account')
  act(() => {
    button.click()
    button.click()
  })
  expect(engine.calls(remove)).toHaveLength(1)
  expect(fetch).toHaveBeenCalledWith(
    '/api/users/42',
    expect.objectContaining({ redirect: 'error' }),
  )
  expect(screen.getByText('Delete #42')).toBeDisabled()
  expect(screen.getByText('Previous')).toBeDisabled()
  expect(screen.queryByText('Account #42 deleted.')).toBeNull()
  engine.routes[list] = page(rows)
  wait.resolve({ status: 204 })
  expect(await screen.findByText('Account #42 deleted.')).toBeVisible()
  expect(await screen.findByText('Delete #20')).toBeVisible()
  expect(screen.queryByText('Next')).toBeNull()
  expect(engine.calls(list)).toHaveLength(2)
})
it.each([
  { status: 404 },
  NETWORK_FAILURE,
  page([target, target]),
  page([], 1),
  page([{ ...target, created_at: '2026-02-29T00:00:00Z' }]),
  page([{ ...target, avatar_url: '//example.org/avatar' }]),
  page([{ ...target, avatar_url: 'http://example.org/avatar' }]),
  page([{ ...target, role: 'unknown' }]),
  page([{ ...target, email: null }]),
])('rejects unavailable or malformed lists %#', async (answer) => {
  setup(answer)
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.queryByText('Delete #42')).toBeNull()
})
it.each([
  [{ status: 404 }, /unavailable/],
  [{ status: 409 }, /conflict/],
  [{ status: 422 }, /rejected/],
  [{ status: 503 }, /not confirmed/],
  [NETWORK_FAILURE, /not confirmed/],
  [{ status: 200 }, /not confirmed/],
  [{ status: 202 }, /not confirmed/],
])('keeps the row and never repeats a failed or uncertain deletion %#', async (answer, message) => {
  const { engine, user } = setup()
  engine.routes[remove] = answer
  await user.click((await dialog(user)).getByText('Delete account'))
  expect(await screen.findByRole('alert')).toHaveTextContent(message)
  expect(screen.getByText('Delete #42')).toBeDisabled()
  expect(screen.queryByText('Account #42 deleted.')).toBeNull()
  engine.routes[list] = page([])
  await user.click(screen.getByText('Reload'))
  expect(await screen.findByText('No users found.')).toBeVisible()
  expect(engine.calls(remove)).toHaveLength(1)
})
it('refreshes permissions after denial', async () => {
  const { engine, user } = setup()
  const modal = await dialog(user)
  engine.routes[me] = { body: USER }
  engine.routes[remove] = { status: 403 }
  await user.click(modal.getByText('Delete account'))
  expect(await screen.findByText(/access to this page/)).toBeVisible()
  expect(screen.queryByText('Users')).toBeNull()
})
it.each(['read', 'delete'])(
  'ignores late %s responses after session replacement',
  async (operation) => {
    const wait = deferred()
    const { engine, user } = setup(operation === 'read' ? wait.promise : undefined)
    if (operation === 'delete') {
      engine.routes[remove] = wait.promise
      await user.click((await dialog(user)).getByText('Delete account'))
    } else await screen.findByText(/Loading users/)
    engine.routes[me] = { body: { ...USER, id: 12, role: 'admin' } }
    engine.routes[list] = page([])
    storeToken('different-session', 3600)
    fireEvent(window, new StorageEvent('storage', { key: TOKEN_KEY }))
    await screen.findByText('No users found.')
    await act(async () => wait.resolve(operation === 'read' ? page([target]) : { status: 204 }))
    expect(screen.queryByText('Delete #42')).toBeNull()
    expect(screen.queryByText('Account #42 deleted.')).toBeNull()
  },
)

import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import App from '../App.jsx'
import { storeToken, TOKEN_KEY } from '../api/http.js'
import { fakeEngine, USER, NETWORK_FAILURE, deferred } from '../test/engine.js'

vi.mock('socket.io-client', async () => {
  const { fakeSocket } = await import('../test/engine.js')
  return { io: (_url, options) => fakeSocket(options) }
})
const item = {
  id: 3,
  author_id: 4,
  name: 'River bank',
  latitude: 45,
  longitude: 19,
  water_type: 'river',
  target_fish: ['carp'],
  season: null,
  time_of_day: null,
  trip_duration: null,
  difficulty: 'beginner',
  recommended_anglers: null,
  equipment: null,
  technique_steps: null,
  tags: [],
  image_url: null,
  created_at: USER.created_at,
  updated_at: null,
  average_rating: null,
  favorite_count: 7,
}
const me = 'GET /users/me'
const read = 'GET /locations/3'
const add = 'PUT /locations/3/favorite'
const remove = 'DELETE /locations/3/favorite'
const query = (page = 1, size = 20) => 'GET /users/me/favorites?page=' + page + '&page_size=' + size
const scan = query(1, 100)
const page = (items = [], total = items.length, number = 1, size = 20) => ({
  body: { items, total, page: number, page_size: size },
})
const rows = (n) =>
  Array.from({ length: n }, (_, i) => ({ ...item, id: i + 10, name: 'Lake ' + i }))
const empty = page([], 0, 1, 100)
function setup(path = '/locations/3', account = USER, answer = empty) {
  window.location.hash = '#' + path
  if (account) storeToken('session', 3600)
  const engine = fakeEngine({
    [me]: { body: account },
    [read]: { body: item },
    [scan]: answer,
    [query()]: page(),
  })
  const user = userEvent.setup()
  render(<App />)
  return { engine, user }
}
const addButton = () => screen.findByRole('button', { name: 'Add to favorites' })
const removeButton = () => screen.findByRole('button', { name: 'Remove from favorites' })

it.each([null, { ...USER, role: 'admin' }])(
  'guards the private collection for viewer %#',
  async (account) => {
    const { engine } = setup('/favorites', account)
    if (account) await screen.findByText(/access to this page/)
    else await screen.findByLabelText('Password')
    expect(screen.queryByRole('link', { name: 'Favorites' })).toBeNull()
    expect(engine.calls(query())).toHaveLength(0)
  },
)
it.each([null, { ...USER, role: 'admin' }])(
  'keeps counts public without private requests for viewer %#',
  async (account) => {
    const { engine } = setup('/locations/3', account)
    if (account) await screen.findByText('admin account')
    expect(await screen.findByText('7 favorites')).toBeVisible()
    expect(screen.queryByText('Add to favorites')).toBeNull()
    expect(engine.calls(scan)).toHaveLength(0)
  },
)
it.each([USER, { ...USER, role: 'author' }, { ...USER, role: 'author', id: 4 }])(
  'confirms membership once, refreshes actual counts and supports removal %#',
  async (account) => {
    const { engine, user } = setup('/locations/3', account)
    const button = await addButton()
    expect(engine.calls(scan)[0].headers.Authorization).toBe('Bearer session')
    const wait = deferred()
    engine.routes[add] = wait.promise
    act(() => {
      button.click()
      button.click()
    })
    expect(engine.calls(add)).toHaveLength(1)
    expect(engine.calls(add)[0].body).toBeUndefined()
    expect(engine.calls(add)[0].headers.Authorization).toBe('Bearer session')
    expect(button).toBeDisabled()
    expect(screen.getByText('7 favorites')).toBeVisible()
    expect(screen.queryByText('Added to favorites.')).toBeNull()
    engine.routes[read] = { body: { ...item, favorite_count: 12 } }
    wait.resolve({ status: 204 })
    await screen.findByText('12 favorites')
    expect(screen.getByText('Added to favorites.')).toBeVisible()
    engine.routes[read] = { body: { ...item, favorite_count: 1 } }
    engine.routes[remove] = { status: 204 }
    await user.click(await removeButton())
    expect(await screen.findByText('1 favorite')).toBeVisible()
    expect(engine.calls(remove)).toHaveLength(1)
    expect(engine.calls(remove)[0].body).toBeUndefined()
    expect(await addButton()).toBeEnabled()
  },
)
it('checks subsequent pages before deciding membership', async () => {
  const { engine } = setup('/locations/3', USER, page(rows(100), 101, 1, 100))
  const wait = deferred()
  engine.routes[query(2, 100)] = wait.promise
  await screen.findByText('Checking favorites…')
  expect(screen.queryByText('Add to favorites')).toBeNull()
  wait.resolve(page([item], 101, 2, 100))
  expect(await removeButton()).toBeEnabled()
  expect(engine.calls(query(2, 100))).toHaveLength(1)
})
it.each([NETWORK_FAILURE, page([item], 102, 2, 100), page(rows(1), 101, 2, 100)])(
  'keeps status unknown on incomplete or inconsistent scans %#',
  async (answer) => {
    const { engine } = setup('/locations/3', USER, page(rows(100), 101, 1, 100))
    engine.routes[query(2, 100)] = answer
    expect(await screen.findByText('Check favorites')).toBeVisible()
    expect(screen.queryByText('Add to favorites')).toBeNull()
    expect(screen.queryByText('Remove from favorites')).toBeNull()
  },
)
it.each([NETWORK_FAILURE, { status: 404 }, { status: 503 }, { status: 200 }, { status: 202 }])(
  'requires verified membership after an uncertain write %#',
  async (answer) => {
    const { user, engine } = setup()
    engine.routes[add] = answer
    await user.click(await addButton())
    const retry = await screen.findByText('Check favorites')
    expect(screen.queryByText('Added to favorites.')).toBeNull()
    expect(screen.queryByText('Remove from favorites')).toBeNull()
    engine.routes[scan] = page([item], 1, 1, 100)
    await user.click(retry)
    expect(await removeButton()).toBeEnabled()
    expect(engine.calls(add)).toHaveLength(1)
  },
)
it('rechecks the public count after an uncertain removal without repeating DELETE', async () => {
  const { engine, user } = setup('/locations/3', USER, page([item], 1, 1, 100))
  engine.routes[remove] = NETWORK_FAILURE
  await user.click(await removeButton())
  engine.routes[scan] = empty
  engine.routes[read] = { body: { ...item, favorite_count: 5 } }
  await user.click(await screen.findByText('Check favorites'))
  expect(await addButton()).toBeEnabled()
  expect(screen.getByText('5 favorites')).toBeVisible()
  expect(engine.calls(remove)).toHaveLength(1)
})
it('does not infer membership from an inconsistent personal list', async () => {
  setup('/locations/3', USER, page([{ ...item, favorite_count: 0 }], 1, 1, 100))
  await screen.findByText('Check favorites')
  expect(screen.queryByText('Remove from favorites')).toBeNull()
  expect(screen.getByText('7 favorites')).toBeVisible()
})
it('flags a zero count after confirmed addition without repeating the write', async () => {
  const { engine, user } = setup()
  const button = await addButton()
  engine.routes[add] = { status: 204 }
  engine.routes[read] = { body: { ...item, favorite_count: 0 } }
  await user.click(button)
  await screen.findByText(/count may be out of date/)
  expect(screen.getByText('7 favorites')).toBeVisible()
  engine.routes[scan] = page([item], 1, 1, 100)
  await user.click(screen.getByText('Check favorites'))
  expect(await removeButton()).toBeEnabled()
  expect(engine.calls(add)).toHaveLength(1)
})
it('retains confirmed membership when a count refresh fails', async () => {
  const { engine, user } = setup()
  const button = await addButton()
  engine.routes[read] = NETWORK_FAILURE
  engine.routes[add] = { status: 204 }
  await user.click(button)
  expect(await screen.findByText(/count may be out of date/)).toBeVisible()
  expect(await removeButton()).toBeEnabled()
  expect(engine.calls(add)).toHaveLength(1)
})
it('re-reads favorites when navigating to details and back after a removal', async () => {
  const { user, engine } = setup('/favorites')
  engine.routes[query()] = page([item])
  engine.routes[scan] = page([item], 1, 1, 100)
  await user.click(await screen.findByRole('link', { name: item.name }))
  engine.routes[remove] = { status: 204 }
  engine.routes[query()] = page()
  await user.click(await removeButton())
  await screen.findByText('Removed from favorites.')
  await user.click(screen.getByText('Back to favorites'))
  expect(await screen.findByText(/no favorite locations/)).toBeVisible()
  expect(screen.getByRole('link', { name: 'Browse locations' })).toHaveAttribute(
    'href',
    '#/locations',
  )
  expect(engine.calls(query())).toHaveLength(2)
})
it('paginates and waits for confirmation before returning to the last remaining page', async () => {
  const { user, engine } = setup()
  await addButton()
  engine.routes[query()] = page(rows(20), 21)
  engine.routes[query(2)] = page([item], 21, 2)
  await user.click(screen.getByRole('link', { name: 'Favorites' }))
  await user.click(await screen.findByText('Next'))
  const button = await screen.findByRole('button', { name: 'Remove River bank from favorites' })
  const wait = deferred()
  engine.routes[remove] = wait.promise
  expect(button.querySelector('svg')).toHaveAttribute('fill', 'currentColor')
  expect(screen.getByText('21 locations')).toBeVisible()
  act(() => {
    button.click()
    button.click()
  })
  expect(screen.getByText(item.name)).toBeVisible()
  expect(engine.calls(remove)).toHaveLength(1)
  expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled()
  engine.routes[query(2)] = page([], 20, 2)
  engine.routes[query()] = page(rows(20))
  wait.resolve({ status: 204 })
  expect(await screen.findByText('Lake 0')).toBeVisible()
  expect(screen.queryByText('Next')).toBeNull()
})
it.each([
  { status: 404 },
  NETWORK_FAILURE,
  page([item, item]),
  page([{ ...item, id: 0 }]),
  page([], 1),
])('shows a retryable collection error %#', async (answer) => {
  const { engine, user } = setup('/favorites')
  engine.routes[query()] = answer
  expect(await screen.findByRole('alert')).toBeVisible()
  engine.routes[query()] = page()
  await user.click(screen.getByText('Try again'))
  await screen.findByText(/no favorite locations/)
})
it('refreshes permissions after a forbidden change', async () => {
  const { engine, user } = setup()
  const button = await addButton()
  engine.routes[add] = { status: 403 }
  engine.routes[me] = { body: { ...USER, role: 'admin' } }
  await user.click(button)
  await screen.findByText('admin account')
  expect(screen.queryByText('Favorites')).toBeNull()
  expect(screen.queryByText('Add to favorites')).toBeNull()
})
it('rejects a write after token replacement', async () => {
  const { engine, user } = setup()
  const button = await addButton()
  storeToken('changed', 3600)
  await user.click(button)
  expect(engine.calls(add)).toHaveLength(0)
  expect(screen.getByText(/Session changed/)).toBeVisible()
})
it.each(['read', 'write'])('isolates delayed %s responses across accounts', async (step) => {
  const wait = deferred()
  const { user, engine } = setup('/locations/3', USER, step === 'read' ? wait.promise : empty)
  if (step === 'write') {
    engine.routes[add] = wait.promise
    await user.click(await addButton())
  } else await screen.findByText('Checking favorites…')
  engine.routes[me] = { body: { ...USER, id: 12, first_name: 'Other' } }
  engine.routes[scan] = empty
  storeToken('new', 3600)
  fireEvent(window, new StorageEvent('storage', { key: TOKEN_KEY }))
  await screen.findByText('Other')
  await addButton()
  await act(async () => wait.resolve(step === 'read' ? page([item], 1, 1, 100) : { status: 204 }))
  expect(screen.queryByText('Remove from favorites')).toBeNull()
  expect(screen.queryByText('Added to favorites.')).toBeNull()
})

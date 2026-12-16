import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { it, expect, vi } from 'vitest'
import App from '../App.jsx'
import { storeToken } from '../api/http.js'
import { fakeEngine, USER, NETWORK_FAILURE, deferred } from '../test/engine.js'

vi.mock('socket.io-client', async () => {
  const { fakeSocket } = await import('../test/engine.js')
  return { io: (_url, options) => fakeSocket(options) }
})

const item = {
  id: 3,
  author_id: 4,
  name: 'Danube bend',
  latitude: 45.25,
  longitude: 19.85,
  water_type: 'river',
  target_fish: ['carp', 'pike'],
  season: 'summer',
  time_of_day: 'dawn',
  trip_duration: '3 hours',
  difficulty: 'beginner',
  recommended_anglers: 2,
  equipment: 'Rod and corn',
  technique_steps: 'Cast near reeds',
  tags: ['free', 'night'],
  image_url: '/uploads/shore.jpg',
  created_at: '2026-10-01T08:00:00Z',
  updated_at: null,
  average_rating: 4,
  favorite_count: 2,
}
const page = (items = [item], total = items.length, number = 1, size = 20) => ({
  body: { items, total, page: number, page_size: size },
})
const list = 'GET /locations?page=1&page_size=20&sort=newest'
const detail = 'GET /locations/3'
function setup(routes, path = '/locations') {
  window.location.hash = '#' + path
  const engine = fakeEngine(routes)
  const user = userEvent.setup()
  render(<App />)
  return { engine, user }
}

it('allows guests to browse, inspect a location and return', async () => {
  const { user } = setup({ [list]: page(), [detail]: { body: item } }, '/')
  await user.click(screen.getByRole('link', { name: 'Locations' }))
  const link = await screen.findByRole('link', { name: item.name })
  expect(screen.getByRole('img')).toHaveAttribute(
    'src',
    new URL(item.image_url, window.location.origin).href,
  )
  await user.click(link)
  await screen.findByRole('heading', { name: item.name })
  for (const value of [
    '#3',
    'User #4',
    'river',
    'beginner',
    'carp, pike',
    'summer',
    'dawn',
    '3 hours',
    '2',
    'Rod and corn',
    'Cast near reeds',
    'free, night',
    '45.25',
    '19.85',
    '4 / 5',
    '2 favorites',
    'No updates',
  ])
    expect(screen.getByText(value)).toBeVisible()
  await user.click(screen.getByText('Back to locations'))
  expect(await screen.findByRole('link', { name: item.name })).toBeVisible()
})

it('omits authorization on public requests even with an active session', async () => {
  storeToken('session', 3600)
  const { engine, user } = setup({
    'GET /users/me': { body: USER },
    [list]: page(),
    [detail]: { body: item },
  })
  await user.click(await screen.findByText(item.name))
  await screen.findByText('User #4')
  for (const key of [list, detail])
    expect(engine.calls(key)[0].headers.Authorization).toBeUndefined()
})

it('combines filters, preserves them across pages and detail links, and resets', async () => {
  const suffix =
    '&page_size=1&q=Blue+%26+Green&water_type=river&species=carp&difficulty=beginner&sort=rating'
  const first = 'GET /locations?page=1' + suffix
  const second = 'GET /locations?page=2' + suffix
  const row = { ...item, name: 'Blue & Green' }
  const { user, engine } = setup(
    {
      'GET /locations?page=1&page_size=1&sort=newest': page([], 0, 1, 1),
      [first]: page([{ ...row, id: 2 }], 2, 1, 1),
      [second]: page([row], 2, 2, 1),
      [detail]: { body: row },
      [list]: page(),
    },
    '/locations?page_size=1',
  )
  await screen.findByText('No fishing locations found.')
  await user.type(screen.getByLabelText('Location name'), ' Blue & Green ')
  await user.type(screen.getByLabelText('Water type'), 'river')
  await user.type(screen.getByLabelText('Fish species'), 'carp')
  await user.selectOptions(screen.getByLabelText('Difficulty'), 'beginner')
  await user.selectOptions(screen.getByLabelText('Sort by'), 'rating')
  await user.click(screen.getByText('Search'))
  await user.click(await screen.findByText('Next'))
  await screen.findByText('Page 2 of 2')
  expect(screen.getAllByRole('search')).toHaveLength(1)
  await user.click(screen.getByText(row.name))
  await user.click(await screen.findByText('Back to locations'))
  await screen.findByText('Page 2 of 2')
  expect(engine.calls(second)).toHaveLength(2)
  expect(screen.getByLabelText('Location name')).toHaveValue(row.name)
  await user.click(screen.getByText('Reset'))
  expect(await screen.findByText(item.name)).toBeVisible()
  expect(screen.getByLabelText('Location name')).toHaveValue('')
})
it('drops unknown and invalid parameters before requesting the list', async () => {
  setup(
    { [list]: page() },
    '/locations?sort=unknown&difficulty=expert&page=-1&page_size=101&admin=1',
  )
  expect(await screen.findByText(item.name)).toBeVisible()
})
it.each([
  ['Location name', 201],
  ['Fish species', 121],
  ['Water type', 41],
])('checks %s limits', async (label, length) => {
  const { user, engine } = setup({ [list]: page() })
  await screen.findByText(item.name)
  const input = screen.getByLabelText(label)
  fireEvent.change(input, { target: { value: 'x'.repeat(length) } })
  await user.click(screen.getByText('Search'))
  expect(input).toHaveFocus()
  expect(input).toHaveAttribute('aria-invalid', 'true')
  expect(input).toHaveAccessibleDescription(/at most/)
  expect(screen.getByRole('alert')).toHaveTextContent(/at most/)
  expect(engine.calls(list)).toHaveLength(1)
})
it('keeps keyboard focus on the results after a search', async () => {
  const { user } = setup({ [list]: page(), [list.replace('&sort', '&q=bend&sort')]: page() })
  await screen.findByText(item.name)
  await user.type(screen.getByLabelText('Location name'), 'bend{Enter}')
  expect(await screen.findByText('1 location')).toHaveFocus()
})
it.each([
  ['popular', { favorite_count: 3 }],
  ['rating', { average_rating: 5 }],
  ['newest', { created_at: '2026-10-02T00:00:00Z' }],
  ['rating', { id: 1 }],
])('rejects inconsistent %s ordering %#', async (sort, changes) => {
  setup(
    { [list.replace('newest', sort)]: page([item, { ...item, id: 5, ...changes }]) },
    '/locations?sort=' + sort,
  )
  expect(await screen.findByRole('alert')).toBeVisible()
})
it('rejects a list returned for a different species', async () => {
  setup({ [list.replace('&sort', '&species=trout&sort')]: page() }, '/locations?species=trout')
  expect(await screen.findByRole('alert')).toBeVisible()
})
it('accepts rated results before unrated ones and honors ascending IDs for ties', async () => {
  setup(
    {
      [list.replace('newest', 'rating')]: page([
        item,
        { ...item, id: 4 },
        { ...item, id: 1, average_rating: null },
      ]),
    },
    '/locations?sort=rating',
  )
  expect(await screen.findByText('3 locations')).toBeVisible()
})
it('ignores late responses from a previous sort', async () => {
  const wait = deferred()
  const { user } = setup({ [list]: wait.promise, [list.replace('newest', 'popular')]: page([]) })
  expect(screen.getByRole('status')).toHaveTextContent(/Loading/)
  await user.selectOptions(screen.getByLabelText('Sort by'), 'popular')
  await user.click(screen.getByText('Search'))
  await screen.findByText('No fishing locations found.')
  await act(async () => wait.resolve(page()))
  expect(screen.queryByText(item.name)).toBeNull()
})
it.each([
  NETWORK_FAILURE,
  { status: 404 },
  { status: 503 },
  { ...page(), status: 202 },
  page([item, item]),
  page([], 1),
  page([item], 1, 2),
])('handles unavailable or inconsistent lists and supports retry %#', async (answer) => {
  const { engine, user } = setup({ [list]: answer })
  expect(await screen.findByRole('alert')).toBeVisible()
  engine.routes[list] = page()
  await user.click(screen.getByText('Try again'))
  expect(await screen.findByText(item.name)).toBeVisible()
})
it.each([
  { id: 4 },
  { author_id: 0 },
  { name: '' },
  { latitude: -91 },
  { longitude: 181 },
  { average_rating: 5.1 },
  { difficulty: 'expert' },
  { favorite_count: -1 },
  { target_fish: [] },
  { tags: [2] },
  { recommended_anglers: 0 },
  { image_url: 'javascript:alert(1)' },
  { created_at: '2026-02-30T12:00:00Z' },
  { updated_at: 'bad' },
  { extra: true },
])('rejects malformed or mismatched details %#', async (changes) => {
  setup({ [detail]: { body: { ...item, ...changes } } }, '/locations/3')
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.queryByText(item.name)).toBeNull()
})
it('handles unavailable location details', async () => {
  setup({ [detail]: { status: 404 } }, '/locations/3')
  expect(await screen.findByRole('alert')).toHaveTextContent(/not found/)
})
it.each(['0', '-3', '3.1', '2147483648', 'abc'])(
  'rejects invalid location ID %s without a request',
  async (id) => {
    setup({}, '/locations/' + id)
    expect(await screen.findByRole('alert')).toHaveTextContent(/Invalid location/)
    expect(fetch).not.toHaveBeenCalled()
  },
)
it('supports optional fields, unrated locations and missing images', async () => {
  setup(
    {
      [detail]: {
        body: {
          ...item,
          average_rating: null,
          season: null,
          time_of_day: null,
          trip_duration: null,
          recommended_anglers: null,
          equipment: null,
          technique_steps: null,
          image_url: null,
          tags: [],
        },
      },
    },
    '/locations/3',
  )
  await screen.findByText('Unrated')
  expect(screen.getAllByText('Not specified')).toHaveLength(6)
  expect(screen.getByText('Photo unavailable')).toBeVisible()
})
it('replaces a broken image and refuses untrusted image hosts', async () => {
  setup({ [list]: page([item, { ...item, id: 4, image_url: 'https://example.org/photo.jpg' }]) })
  const photo = await screen.findByRole('img')
  fireEvent.error(photo)
  expect(screen.getAllByText('Photo unavailable')).toHaveLength(2)
})

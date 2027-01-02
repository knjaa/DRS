import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { it, expect, vi } from 'vitest'
import App from '../App.jsx'
import { storeToken, TOKEN_KEY } from '../api/http.js'
import { rateLocation } from '../api/locations.js'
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

const popular = 'GET /locations?page=1&page_size=3&sort=popular'
const top = [
  item,
  { ...item, id: 5, name: 'Lake', favorite_count: 1 },
  { ...item, id: 6, name: 'Quiet', average_rating: null, image_url: null, favorite_count: 0 },
]
it('links to popular locations and shows missing photos and unrated results', async () => {
  const { user, engine } = setup({ [popular]: page(top, 9, 1, 3), [detail]: { body: item } }, '/')
  const link = await screen.findByRole('link', { name: item.name })
  expect(engine.calls(popular)).toHaveLength(1)
  expect(screen.getAllByRole('article')).toHaveLength(3)
  expect(screen.getByText('Unrated')).toBeVisible()
  expect(screen.getByText('Photo unavailable')).toBeVisible()
  expect(screen.queryByRole('button', { name: /Add to favorites/ })).toBeNull()
  expect(screen.getByRole('link', { name: 'View all' })).toHaveAttribute(
    'href',
    '#/locations?sort=popular',
  )
  await user.click(link)
  await screen.findByRole('heading', { name: item.name })
})
it('rejects incorrect popularity order and can retry into an empty state', async () => {
  const { engine, user } = setup({ [popular]: page([...top].reverse(), 3, 1, 3) }, '/')
  await screen.findByRole('alert')
  engine.routes[popular] = page([], 0, 1, 3)
  await user.click(screen.getByText('Try again'))
  expect(await screen.findByText('No fishing locations found.')).toBeVisible()
})
it.each(['reader', 'author'])('shares membership reads and guards writes for %s', async (role) => {
  storeToken('jwt', 3600)
  const lookup = 'GET /users/me/favorites?page=1&page_size=100'
  const put = 'PUT /locations/3/favorite'
  const wait = deferred()
  const { engine, user } = setup(
    {
      [popular]: page(top, 3, 1, 3),
      'GET /users/me': { body: { ...USER, role } },
      [lookup]: page([top[1]], 1, 1, 100),
      [put]: wait.promise,
      [detail]: { body: { ...item, favorite_count: 3 } },
    },
    '/',
  )
  const button = await screen.findByRole('button', { name: /Add to favorites.*Danube/ })
  expect(screen.getByRole('button', { name: /Remove from favorites.*Lake/ })).toBeEnabled()
  expect(engine.calls(lookup)).toHaveLength(1)
  expect(button.closest('a')).toBeNull()
  await user.dblClick(button)
  expect(engine.calls(put)).toHaveLength(1)
  expect(button).toBeDisabled()
  await act(async () => wait.resolve({ status: 204 }))
  expect(await screen.findByRole('button', { name: /Remove from favorites.*Danube/ })).toBeEnabled()
  expect(screen.getByText('3 favorites')).toBeInTheDocument()
})
it('keeps administrator cards read only', async () => {
  storeToken('jwt', 3600)
  setup(
    { [popular]: page(top, 3, 1, 3), 'GET /users/me': { body: { ...USER, role: 'admin' } } },
    '/',
  )
  await screen.findByText('admin account')
  await screen.findByText(item.name)
  expect(document.querySelector('.card-heart')).toBeNull()
})

it('searches from home on Enter without injecting additional filters', async () => {
  const route = 'GET /locations?page=1&page_size=20&q=%C4%8Ca%C4%8Dak+%26+%23%2B&sort=newest'
  const { user, engine } = setup({ [route]: page([{ ...item, name: 'Čačak & #+' }]) }, '/')
  await user.type(screen.getByRole('searchbox'), '  Čačak & #+  {Enter}')
  await screen.findByRole('link', { name: 'Čačak & #+' })
  expect(engine.calls(route)).toHaveLength(1)
})
it('opens the unfiltered list on blank button submission and rejects oversized queries', async () => {
  const { user, engine } = setup({ [list]: page(), [popular]: page([], 0, 1, 3) }, '/')
  const field = screen.getByRole('searchbox')
  const button = screen.getByRole('button', { name: 'Search' })
  fireEvent.change(field, { target: { value: 'x'.repeat(201) } })
  await user.click(button)
  expect(screen.getByRole('alert')).toHaveTextContent('200')
  expect(field).toHaveFocus()
  expect(engine.calls(list)).toHaveLength(0)
  fireEvent.change(field, { target: { value: '  ' } })
  await user.click(button)
  await screen.findByRole('link', { name: item.name })
  expect(engine.calls(list)).toHaveLength(1)
})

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
    'river',
    'beginner',
    'carp',
    'pike',
    'summer',
    'dawn',
    '3 hours',
    '2',
    'Rod and corn',
    'Cast near reeds',
    'free',
    'night',
    '45.25',
    '19.85',
    '4 / 5',
    '2 favorites',
    'No updates',
  ])
    expect(screen.getByText(value)).toBeVisible()
  expect(document.querySelectorAll('.quick-facts svg')).toHaveLength(6)
  expect(Array.from(document.querySelectorAll('.guide-badges li'), (n) => n.textContent)).toEqual([
    ...item.target_fish,
    ...item.tags,
  ])
  await user.click(screen.getByText('Back to locations'))
  expect(await screen.findByRole('link', { name: item.name })).toBeVisible()
})

it('uses signed API coordinates for the map and keeps independent links and coordinates', async () => {
  setup({ [detail]: { body: { ...item, latitude: -45.25, longitude: -19.85 } } }, '/locations/3')
  const frame = await screen.findByTitle('Interactive location map')
  const url = new URL(frame.src)
  expect(url.origin + url.pathname).toBe('https://www.openstreetmap.org/export/embed.html')
  expect(url.searchParams.get('marker')).toBe('-45.25,-19.85')
  const [w, s, e, n] = url.searchParams.get('bbox').split(',').map(Number)
  expect((w + e) / 2).toBeCloseTo(-19.85)
  expect((s + n) / 2).toBeCloseTo(-45.25)
  expect(screen.queryByText('Location ID')).toBeNull()
  expect(screen.queryByText('User #4')).toBeNull()
  expect(screen.getByText('45.25').parentElement).toHaveTextContent('45.25° S')
  expect(screen.getByRole('link', { name: 'Open in OpenStreetMap' })).toHaveAttribute(
    'href',
    'https://www.openstreetmap.org/?mlat=-45.25&mlon=-19.85#map=14/-45.25/-19.85',
  )
})
it('omits authorization on public requests even with an active session', async () => {
  storeToken('session', 3600)
  const { engine, user } = setup({
    'GET /users/me': { body: USER },
    [list]: page(),
    [detail]: { body: item },
  })
  await user.click(await screen.findByText(item.name))
  await screen.findByTitle('Interactive location map')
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
it('opens filters and moves directly to a numbered page without dropping the query', async () => {
  const first = 'GET /locations?page=1&page_size=1&q=bend&sort=newest'
  const { user, engine } = setup(
    { [first]: page([item], 3, 1, 1), [first.replace('page=1', 'page=3')]: page([item], 3, 3, 1) },
    '/locations?q=bend&page_size=1',
  )
  const filters = screen.getByRole('button', { name: 'Filters' })
  await user.click(filters)
  expect(filters).toHaveAttribute('aria-expanded', 'true')
  await user.click(await screen.findByRole('button', { name: 'Page 3' }))
  expect(await screen.findByText('Page 3 of 3')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  expect(screen.getByRole('searchbox')).toHaveValue('bend')
  expect(engine.calls(first)).toHaveLength(1)
})
it('shares favorite lookup across listing cards and isolates card links from actions', async () => {
  storeToken('jwt', 3600)
  const lookup = 'GET /users/me/favorites?page=1&page_size=100'
  const { engine } = setup({
    [list]: page([item, { ...item, id: 4, name: 'Lake' }]),
    'GET /users/me': { body: USER },
    [lookup]: page([], 0, 1, 100),
  })
  const heart = await screen.findByRole('button', { name: /Add to favorites.*Lake/ })
  expect(heart.closest('a')).toBeNull()
  expect(engine.calls(lookup)).toHaveLength(1)
  expect(screen.queryByRole('link', { name: 'Add location' })).toBeNull()
})
it('resets an unsent filter while preserving the selected sort', async () => {
  const { user } = setup({ [list.replace('newest', 'popular')]: page() }, '/locations?sort=popular')
  await screen.findByText(item.name)
  expect(screen.queryByText('Reset')).toBeNull()
  await user.type(screen.getByRole('searchbox'), 'river')
  await user.click(screen.getByText('Reset'))
  expect(screen.getByRole('searchbox')).toHaveValue('')
  expect(screen.getByLabelText('Sort by')).toHaveValue('popular')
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

const put = 'PUT /locations/3/rating'
const me = 'GET /users/me'
const score = (value) => screen.getByRole('radio', { name: String(value) })
async function ratingSession(account = USER) {
  if (account) storeToken('rating-session', 3600)
  const session = setup({ [me]: { body: account }, [detail]: { body: item } }, '/locations/3')
  if (account) await screen.findByText(account.first_name)
  await screen.findByRole('heading', { name: item.name })
  expect(session.engine.calls(detail)).toHaveLength(1)
  return session
}

it('previews stars and supports keyboard selection without submitting', async () => {
  const { engine, user } = await ratingSession()
  const filled = () => document.querySelectorAll('.rating-options svg[fill="currentColor"]').length
  await user.hover(score(4))
  expect(filled()).toBe(4)
  await user.unhover(score(4))
  expect(filled()).toBe(0)
  score(1).focus()
  await user.keyboard(' {ArrowRight}')
  expect(score(2)).toBeChecked()
  expect(filled()).toBe(2)
  expect(engine.calls(put)).toHaveLength(0)
})
it.each([
  null,
  { ...USER, role: 'admin' },
  { ...USER, id: item.author_id, role: 'author' },
  { ...USER, id: item.author_id },
])('shows the average without a rating action for restricted viewers %#', async (account) => {
  const { engine } = await ratingSession(account)
  expect(screen.getByText('4 / 5')).toBeVisible()
  expect(screen.queryByRole('radio')).toBeNull()
  expect(engine.calls(put)).toHaveLength(0)
})

it.each(['reader', 'author'])(
  'lets a non-owner %s set and update a rating without guessing the average',
  async (role) => {
    const { user, engine } = await ratingSession({ ...USER, role })
    const save = screen.getByRole('button', { name: 'Save rating' })
    expect(save).toBeDisabled()
    expect(screen.getByRole('group', { name: 'Rate this location' })).toBeVisible()
    expect(screen.getAllByRole('radio')).toHaveLength(5)
    expect(screen.queryByRole('radio', { checked: true })).toBeNull()
    const write = deferred()
    const read = deferred()
    engine.routes[put] = write.promise
    engine.routes[detail] = read.promise
    await user.click(score(5))
    act(() => {
      save.click()
      save.click()
    })
    expect(screen.getByText('Saving rating…')).toBeVisible()
    expect(engine.calls(put)).toHaveLength(1)
    expect(engine.calls(put)[0].body).toEqual({ value: 5 })
    expect(engine.calls(put)[0].headers.Authorization).toBe('Bearer rating-session')
    expect(fetch).toHaveBeenCalledWith(
      '/api/locations/3/rating',
      expect.objectContaining({ method: 'PUT', redirect: 'error' }),
    )
    expect(screen.queryByText(/Last confirmed/)).toBeNull()
    write.resolve({ body: { value: 5 } })
    await screen.findByText('Refreshing average…')
    expect(screen.getByText('4 / 5')).toBeVisible()
    expect(screen.getByText('Last confirmed rating: 5 / 5')).toBeVisible()
    expect(score(1)).toBeDisabled()
    read.resolve({ body: { ...item, average_rating: 4.25 } })
    await screen.findByText('4.25 / 5')
    const update = screen.getByText('Update rating')
    expect(update).toBeDisabled()
    engine.routes[put] = { body: { value: 1 } }
    engine.routes[detail] = { body: { ...item, average_rating: 3.25 } }
    await user.click(score(1))
    await user.click(update)
    await screen.findByText('3.25 / 5')
    expect(engine.calls(put).map((request) => request.body)).toEqual([{ value: 5 }, { value: 1 }])
    expect(engine.calls(detail).at(-1).headers.Authorization).toBeUndefined()
  },
)

it.each([0, 6, 1.5, '4', null])('rejects invalid rating %j before transmission', async (value) => {
  const engine = fakeEngine({})
  await expect(rateLocation(3, value)).rejects.toThrow()
  expect(engine.calls(put)).toHaveLength(0)
})

it.each([
  NETWORK_FAILURE,
  { status: 503 },
  { status: 202, body: { value: 3 } },
  { status: 204 },
  { body: { value: 4 } },
  { body: { value: '3' } },
  { body: { value: 3, extra: true } },
])('never confirms or repeats an uncertain rating %#', async (answer) => {
  const { engine, user } = await ratingSession()
  engine.routes[put] = answer
  await user.click(score(3))
  await user.click(screen.getByText('Save rating'))
  expect(await screen.findByRole('alert')).toHaveTextContent(/not confirmed/)
  expect(screen.queryByText(/Last confirmed/)).toBeNull()
  expect(screen.getByText('4 / 5')).toBeVisible()
  expect(screen.getByText('Save rating')).toBeDisabled()
  expect(engine.calls(put)).toHaveLength(1)
})

it.each([
  { status: 404 },
  NETWORK_FAILURE,
  { body: { ...item, id: 8 } },
  { body: { ...item, average_rating: null } },
])('retries only the average read after a confirmed write %#', async (answer) => {
  const { user, engine } = await ratingSession()
  engine.routes[put] = { body: { value: 2 } }
  engine.routes[detail] = answer
  await user.click(score(2))
  await user.click(screen.getByText('Save rating'))
  expect(await screen.findByRole('alert')).toHaveTextContent(/Rating saved/)
  engine.routes[detail] = { body: { ...item, average_rating: 3.5 } }
  await user.click(screen.getByText('Refresh average'))
  await screen.findByText('3.5 / 5')
  expect(engine.calls(put)).toHaveLength(1)
})

it('keeps the stale average warning if a subsequent change is rejected', async () => {
  const { user, engine } = await ratingSession()
  engine.routes[put] = { body: { value: 2 } }
  engine.routes[detail] = NETWORK_FAILURE
  await user.click(score(2))
  await user.click(screen.getByText('Save rating'))
  await screen.findByText('Refresh average')
  engine.routes[put] = { status: 422 }
  await user.click(score(5))
  await user.click(screen.getByText('Update rating'))
  await screen.findByText(/server rejected/)
  expect(screen.getByText(/average may be out of date/)).toBeVisible()
  expect(screen.getByText('Last confirmed rating: 2 / 5')).toBeVisible()
  engine.routes[detail] = { body: { ...item, average_rating: 3.75 } }
  await user.click(screen.getByText('Refresh average'))
  await screen.findByText('3.75 / 5')
  expect(engine.calls(put)).toHaveLength(2)
})

it.each([404, 405, 501, 422])('handles HTTP %i without faking success', async (status) => {
  const { user, engine } = await ratingSession()
  engine.routes[put] = { status }
  await user.click(score(2))
  await user.click(screen.getByText('Save rating'))
  expect(await screen.findByRole('alert')).toHaveTextContent(
    status === 422 ? /rejected/ : /unavailable/,
  )
  expect(screen.queryByText(/Last confirmed/)).toBeNull()
})

it.each([401, 403])('withdraws rating controls on HTTP %i', async (status) => {
  const { user, engine } = await ratingSession()
  engine.routes[me] = { body: { ...USER, role: 'admin' } }
  engine.routes[put] = { status }
  await user.click(score(2))
  await user.click(screen.getByText('Save rating'))
  await screen.findByText(status === 401 ? 'Sign in' : 'admin account')
  expect(screen.queryByRole('radio')).toBeNull()
  if (status === 403) expect(engine.calls(me)).toHaveLength(2)
})

it('blocks a write before a cross-tab token change is announced', async () => {
  const { user, engine } = await ratingSession()
  await user.click(score(4))
  storeToken('other', 3600)
  await user.click(screen.getByText('Save rating'))
  expect(engine.calls(put)).toHaveLength(0)
  expect(screen.getByRole('alert')).toHaveTextContent(/Session changed/)
})

it.each(['write', 'refresh'])('ignores a late %s after an account switch', async (step) => {
  const { user, engine } = await ratingSession()
  const wait = deferred()
  engine.routes[put] = step === 'write' ? wait.promise : { body: { value: 5 } }
  if (step === 'refresh') engine.routes[detail] = wait.promise
  await user.click(score(5))
  await user.click(screen.getByText('Save rating'))
  if (step === 'refresh') await screen.findByText('Refreshing average…')
  engine.routes[me] = { body: { ...USER, id: 22, first_name: 'Other' } }
  engine.routes[detail] = { body: item }
  storeToken('replacement', 3600)
  fireEvent(window, new StorageEvent('storage', { key: TOKEN_KEY }))
  await screen.findByText('Other')
  await screen.findByText('Save rating')
  await act(async () =>
    wait.resolve({ body: step === 'write' ? { value: 5 } : { ...item, average_rating: 5 } }),
  )
  expect(screen.queryByText(/Last confirmed/)).toBeNull()
  expect(screen.getByText('4 / 5')).toBeVisible()
  expect(score(5)).not.toBeChecked()
})

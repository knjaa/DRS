import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, it, expect, vi } from 'vitest'
import App from '../App.jsx'
import { storeToken, TOKEN_KEY } from '../api/http.js'
import { fakeEngine, USER, NETWORK_FAILURE, deferred } from '../test/engine.js'

vi.mock('socket.io-client', async () => {
  const { fakeSocket } = await import('../test/engine.js')
  return { io: (_url, options) => fakeSocket(options) }
})
afterEach(() => vi.restoreAllMocks())

const location = {
  id: 3,
  author_id: 4,
  name: 'River bend',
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
const row = {
  id: 5,
  location_id: 3,
  user_id: USER.id,
  created_at: USER.created_at,
  title: 'Quiet bank',
  text: 'First line\nSecond line',
  image_url: null,
}
const page = (items = [], total = items.length, number = 1) => ({
  body: { items, total, page: number, page_size: 20 },
})
const query = (number = 1) => 'GET /locations/3/comments?page=' + number + '&page_size=20'
const post = 'POST /locations/3/comments'
const me = 'GET /users/me'
const created = { status: 201, body: row }
function setup(account = USER, answer = page()) {
  window.location.hash = '#/locations/3'
  if (account) storeToken('comment-session', 3600)
  const engine = fakeEngine({
    [me]: { body: account },
    'GET /locations/3': { body: location },
    [query()]: answer,
    [post]: created,
    'GET /users/me/favorites?page=1&page_size=100': {
      body: { items: [], total: 0, page: 1, page_size: 100 },
    },
  })
  render(<App />)
  return { engine, user: userEvent.setup() }
}
function fill(title = row.title, text = row.text) {
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: title } })
  fireEvent.change(screen.getByLabelText('Comment'), { target: { value: text } })
}
async function button() {
  if (!screen.queryByRole('button', { name: 'Post comment' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Add a comment' }))
  return screen.findByRole('button', { name: 'Post comment' })
}
it('opens the form on demand and discards a cancelled draft without posting', async () => {
  const { user, engine } = setup()
  const add = await screen.findByRole('button', { name: 'Add a comment' })
  expect(screen.queryByLabelText('Title')).toBeNull()
  await user.click(add)
  expect(screen.getByLabelText('Title')).toHaveFocus()
  fill()
  await user.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(screen.queryByLabelText('Title')).toBeNull()
  await user.click(add)
  expect(screen.getByLabelText('Title')).toHaveValue('')
  expect(engine.calls(post)).toHaveLength(0)
})
async function upload(user) {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:catch')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  await user.upload(
    screen.getByLabelText('Catch image (optional)'),
    new File(['test'], 'catch.webp', { type: 'image/webp' }),
  )
  expect(screen.getByAltText('Catch image (optional) preview')).toBeVisible()
  return revoke
}

it.each([null, { ...USER, role: 'admin' }])(
  'renders public comments without a write action %#',
  async (account) => {
    const { engine } = setup(account, page([row]))
    if (account) await screen.findByText('admin account')
    expect(await screen.findByText(row.title)).toBeVisible()
    expect(screen.queryByText('Post comment')).toBeNull()
    expect(engine.calls(query()).every((call) => !call.headers.Authorization)).toBe(true)
  },
)
it('escapes markup and blocks untrusted image hosts', async () => {
  const text = '<script>bad()</script>'
  const title = '<img src=x onerror=bad()>'
  setup(null, page([{ ...row, text, title, image_url: 'https://example.org/untrusted.jpg' }]))
  expect(await screen.findByText(title)).toBeVisible()
  expect(screen.getByText(text)).toBeVisible()
  expect(screen.getByText('Comment image unavailable.')).toBeVisible()
  expect(document.querySelector('.location-comment script, .location-comment img')).toBeNull()
})
it('paginates newest-first without losing a draft', async () => {
  const { user, engine } = setup(
    USER,
    page(
      Array.from({ length: 20 }, (_, i) => ({ ...row, id: 50 - i, title: 'Note ' + i })),
      21,
    ),
  )
  engine.routes[query(2)] = page([row], 21, 2)
  await button()
  fill('draft', 'example')
  await user.click(await screen.findByText('Next'))
  expect(await screen.findByText(row.title)).toBeVisible()
  expect(screen.getByText('Next')).toBeDisabled()
  expect(screen.getByLabelText('Title')).toHaveValue('draft')
})
it.each([
  NETWORK_FAILURE,
  { status: 404 },
  { status: 503 },
  page([row, row]),
  page([{ ...row, location_id: 4 }]),
  page([{ ...row, user_id: 0 }]),
  page([{ ...row, image_url: 'javascript:alert(1)' }]),
  page([{ ...row, title: ' ' }]),
  page([{ ...row, created_at: 'invalid' }]),
  page([
    { ...row, created_at: '2026-10-01T10:00:00.000001Z' },
    { ...row, id: 6, created_at: '2026-10-01T10:00:00.000002+00:00' },
  ]),
  page([row, { ...row, id: 6, created_at: '2027-01-01T00:00:00Z' }]),
  page([], 1),
])('rejects invalid or unavailable pages and retries only GET %#', async (answer) => {
  const { user, engine } = setup(null, answer)
  const retry = await screen.findByText('Reload comments')
  expect(screen.queryByText(row.title)).toBeNull()
  engine.routes[query()] = page()
  await user.click(retry)
  expect(await screen.findByText('No comments yet.')).toBeVisible()
  expect(engine.calls(post)).toHaveLength(0)
})
it.each([USER, { ...USER, role: 'author' }, { ...USER, role: 'author', id: 4 }])(
  'submits one multipart request and refreshes only after confirmation %#',
  async (account) => {
    const { user, engine } = setup(account)
    const submit = await button()
    await screen.findByText('No comments yet.')
    fill(' Quiet bank ', ' First line\nSecond line ')
    const wait = deferred()
    engine.routes[post] = wait.promise
    act(() => {
      submit.click()
      submit.click()
    })
    expect(submit).toBeDisabled()
    expect(screen.queryByText('Comment posted.')).toBeNull()
    expect(engine.calls(post)).toHaveLength(1)
    const { headers, body } = engine.calls(post)[0]
    expect(headers.Authorization).toBe('Bearer comment-session')
    expect(headers['Content-Type']).toBeUndefined()
    expect([...body.entries()]).toEqual([
      ['title', row.title],
      ['text', row.text],
    ])
    expect(fetch).toHaveBeenCalledWith(
      '/api/locations/3/comments',
      expect.objectContaining({ redirect: 'error', method: 'POST' }),
    )
    const saved = { ...row, user_id: account.id, text: 'First line\r\nSecond line' }
    engine.routes[query()] = page([saved])
    wait.resolve({ status: 201, body: saved })
    expect(await screen.findByText('Comment posted.')).toBeVisible()
    expect(await screen.findByText(row.title)).toBeVisible()
    expect(screen.getByLabelText('Title')).toHaveValue('')
    await user.type(screen.getByLabelText('Title'), 'new')
    expect(screen.queryByText('Comment posted.')).toBeNull()
  },
)
it('sends the selected image and clears its preview after confirmation', async () => {
  const { user, engine } = setup()
  const submit = await button()
  fill()
  const revoke = await upload(user)
  const saved = { ...row, image_url: '/uploads/catch.webp' }
  engine.routes[post] = { status: 201, body: saved }
  engine.routes[query()] = page([saved])
  await user.click(submit)
  const img = await screen.findByAltText('Catch shared by user #7')
  expect(img.src).toMatch(/uploads\/catch.webp$/)
  expect(engine.calls(post)[0].body.get('image').name).toBe('catch.webp')
  expect(revoke).toHaveBeenCalledWith('blob:catch')
  fireEvent.error(img)
  expect(screen.getByText('Comment image unavailable.')).toBeVisible()
})
it('requires nonblank input and rejects oversized titles and empty images', async () => {
  const { user, engine } = setup()
  const submit = await button()
  fill(' ', ' ')
  await user.click(submit)
  expect(screen.getByLabelText('Title')).toHaveFocus()
  expect(screen.getByLabelText('Comment')).toHaveAccessibleDescription('Enter a comment.')
  fill('x'.repeat(201))
  await user.click(submit)
  expect(screen.getByText('Use at most 200 characters.')).toBeVisible()
  fill()
  const picker = screen.getByLabelText('Catch image (optional)')
  await user.upload(picker, new File([], 'empty.jpg', { type: 'image/jpeg' }))
  await user.click(submit)
  expect(picker).toHaveFocus()
  expect(engine.calls(post)).toHaveLength(0)
})
it.each([
  NETWORK_FAILURE,
  { status: 503 },
  { status: 404 },
  { status: 200, body: row },
  { status: 201, body: { ...row, user_id: 44 } },
  { status: 201, body: { ...row, location_id: 4 } },
  { status: 201, body: { ...row, text: 'different' } },
  { status: 201, body: { ...row, image_url: '/uploads/other.jpg' } },
])('preserves drafts and blocks a repeated unconfirmed post %#', async (answer) => {
  const { engine, user } = setup()
  const submit = await button()
  engine.routes[post] = answer
  fill()
  await user.click(submit)
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.queryByText('Comment posted.')).toBeNull()
  expect(screen.getByLabelText('Title')).toHaveValue(row.title)
  expect(submit).toBeDisabled()
  expect(engine.calls(post)).toHaveLength(1)
})
it.each([400, 413, 415, 422])('permits correction on HTTP %i', async (status) => {
  const { engine, user } = setup()
  const submit = await button()
  engine.routes[post] = { status }
  fill()
  await user.click(submit)
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(submit).toBeEnabled()
})
it.each([401, 403])('rechecks access on HTTP %i', async (status) => {
  const { engine, user } = setup()
  const submit = await button()
  engine.routes[post] = { status }
  engine.routes[me] = { body: { ...USER, role: 'admin' } }
  fill()
  await user.click(submit)
  await screen.findByText(status === 401 ? 'Sign in' : 'admin account')
  expect(screen.queryByText('Post comment')).toBeNull()
})
it('clears the previous success on an empty second submission', async () => {
  const { engine, user } = setup()
  const submit = await button()
  fill()
  await user.click(submit)
  await screen.findByText('Comment posted.')
  await user.click(await button())
  expect(screen.getByLabelText('Title')).toHaveFocus()
  expect(screen.queryByText('Comment posted.')).toBeNull()
  expect(engine.calls(post)).toHaveLength(1)
})

it('does not resend when a list refresh fails after successful posting', async () => {
  const { engine, user } = setup()
  const submit = await button()
  await screen.findByText('No comments yet.')
  engine.routes[query()] = NETWORK_FAILURE
  fill()
  await user.click(submit)
  await screen.findByText('Comment posted.')
  const retry = await screen.findByText('Reload comments')
  engine.routes[query()] = page([row])
  await user.click(retry)
  await screen.findByText(row.title)
  expect(engine.calls(post)).toHaveLength(1)
})
it('discards the previous page read after a confirmed post', async () => {
  const wait = deferred()
  const { engine, user } = setup(USER, wait.promise)
  const submit = await button()
  engine.routes[query()] = page([row])
  fill()
  await user.click(submit)
  await screen.findByText(row.title)
  await act(async () => wait.resolve(page()))
  expect(screen.getByText(row.title)).toBeVisible()
})
it('ignores a previous account’s late confirmation and clears its draft', async () => {
  const { engine, user } = setup()
  const submit = await button()
  const wait = deferred()
  engine.routes[post] = wait.promise
  fill()
  await user.click(submit)
  storeToken('changed', 3600)
  engine.routes[me] = { body: { ...USER, id: 12, first_name: 'Other' } }
  fireEvent(window, new StorageEvent('storage', { key: TOKEN_KEY }))
  await screen.findByText('Other')
  await button()
  await act(async () => wait.resolve(created))
  expect(screen.getByLabelText('Title')).toHaveValue('')
  expect(screen.queryByText('Comment posted.')).toBeNull()
})

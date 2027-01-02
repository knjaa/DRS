import L from 'leaflet'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { it, expect, vi, afterEach } from 'vitest'
import App from '../App.jsx'
import { storeToken, TOKEN_KEY } from '../api/http.js'
import { fakeEngine, USER, NETWORK_FAILURE, deferred } from '../test/engine.js'

vi.mock('socket.io-client', async () => {
  const { fakeSocket } = await import('../test/engine.js')
  return { io: (_url, options) => fakeSocket(options) }
})
afterEach(() => vi.restoreAllMocks())

const author = { ...USER, role: 'author' }
const item = {
  id: 3,
  author_id: USER.id,
  name: 'Quiet bend',
  latitude: 0,
  longitude: -180,
  water_type: 'river',
  target_fish: ['carp', 'pike'],
  season: 'spring',
  time_of_day: 'dawn',
  trip_duration: '3 hours',
  difficulty: 'beginner',
  recommended_anglers: 2,
  equipment: 'Rod',
  technique_steps: 'Cast',
  tags: ['free', 'night'],
  image_url: '/uploads/old.jpg',
  created_at: USER.created_at,
  updated_at: null,
  average_rating: null,
  favorite_count: 0,
}
const me = 'GET /users/me'
const read = 'GET /locations/3'
const create = 'POST /locations'
const edit = 'PATCH /locations/3'
const remove = 'DELETE /locations/3'
function setup(path = '3', account = author) {
  window.location.hash = '#/locations/' + path
  if (account) storeToken('session', 3600)
  const engine = fakeEngine({ [me]: { body: account }, [read]: { body: item } })
  const user = userEvent.setup()
  render(<App />)
  return { engine, user }
}
async function editor() {
  const session = setup()
  await session.user.click(await screen.findByText('Edit location'))
  return session
}
function fill(label, value) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}
function completeForm() {
  const values = {
    'Location name': item.name,
    Latitude: '0',
    Longitude: '-180',
    'Water type': 'river',
    'Target fish': 'carp\npike',
    Season: 'spring',
    'Time of day': 'dawn',
    'Trip duration': '3 hours',
    Difficulty: 'beginner',
    'Recommended anglers': '2',
    'Equipment and bait': 'Rod',
    'Fishing technique': 'Cast',
    Tags: 'free\nnight',
  }
  for (const [label, value] of Object.entries(values)) fill(label, value)
}
async function upload(user, label) {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const file = new File(['image'], 'new.png', { type: 'image/png' })
  await user.upload(screen.getByLabelText(label), file)
  expect(screen.getByAltText(label + ' preview')).toBeVisible()
  return revoke
}
it.each([null, 'admin', 'reader'])('guards the create page from %s', async (role) => {
  const { engine } = setup('new', role ? { ...USER, role } : null)
  if (role) await screen.findByText(/access to this page/)
  else await screen.findByLabelText('Password')
  expect(screen.queryByText('Publish location')).toBeNull()
  expect(engine.calls(create)).toHaveLength(0)
})
it.each([USER, { ...USER, role: 'admin' }, { ...author, id: 8 }])(
  'offers no owner actions to unauthorized users %#',
  async (account) => {
    setup('3', account)
    await screen.findByText(item.name)
    expect(screen.queryByText('Edit location')).toBeNull()
    expect(screen.queryByText('Delete location')).toBeNull()
  },
)
it('publishes once with whitelisted multipart parts and repeated lists', async () => {
  const { user, engine } = setup('new')
  const wait = deferred()
  engine.routes[create] = wait.promise
  const publish = await screen.findByText('Publish location')
  completeForm()
  const revoke = await upload(user, 'Location image')
  act(() => {
    publish.click()
    publish.click()
  })
  expect(engine.calls(create)).toHaveLength(1)
  const { body, headers } = engine.calls(create)[0]
  expect(headers.Authorization).toBe('Bearer session')
  expect(headers['Content-Type']).toBeUndefined()
  expect(body.getAll('target_fish')).toEqual(item.target_fish)
  expect(body.getAll('tags')).toEqual(item.tags)
  expect(body.get('image').name).toBe('new.png')
  expect(body.get('latitude')).toBe('0')
  expect(body.get('longitude')).toBe('-180')
  expect(body.has('author_id')).toBe(false)
  expect(body.has('id')).toBe(false)
  expect(screen.queryByText('Location published.')).toBeNull()
  wait.resolve({ status: 201, body: item })
  expect(await screen.findByText('Location published.')).toBeVisible()
  expect(screen.getByText('Location published.')).toHaveFocus()
  expect(revoke).toHaveBeenCalledWith('blob:preview')
})
it.each([
  { status: 200, body: item },
  { status: 201, body: { ...item, image_url: null } },
  { status: 201, body: { ...item, image_url: 'https://example.org/untrusted.jpg' } },
  { status: 201, body: { ...item, author_id: 9 } },
])('never confirms an invalid publication response %#', async (answer) => {
  const { user, engine } = setup('new')
  engine.routes[create] = answer
  const publish = await screen.findByText('Publish location')
  completeForm()
  await upload(user, 'Location image')
  await user.click(publish)
  expect(await screen.findByRole('alert')).toHaveTextContent(/not confirmed/)
  expect(publish).toBeDisabled()
  expect(engine.calls(create)).toHaveLength(1)
  expect(screen.queryByText('Location published.')).toBeNull()
})
it('requires fields and validates coordinates, lengths, species, integer and image', async () => {
  const { user, engine } = setup('new')
  const publish = await screen.findByText('Publish location')
  completeForm()
  fill('Latitude', '90.01')
  fill('Longitude', '-181')
  fill('Location name', 'x'.repeat(201))
  fill('Recommended anglers', '1.5')
  fill('Target fish', '  ')
  await user.click(publish)
  expect(screen.getByLabelText('Location name')).toHaveFocus()
  expect(screen.getAllByText(/Enter a decimal/)).toHaveLength(2)
  expect(screen.getByText(/whole number/)).toBeVisible()
  expect(screen.getByText(/at least one species/)).toBeVisible()
  expect(screen.getByText(/Choose a location image/)).toBeVisible()
  expect(screen.getByLabelText('Location image')).toHaveAccessibleDescription(
    'Choose a location image.',
  )
  expect(engine.calls(create)).toHaveLength(0)
})
it('sends only changed fields, preserves commas and confirms the server result', async () => {
  const { user, engine } = await editor()
  await user.click(screen.getByRole('button', { name: 'Remove carp' }))
  await user.click(screen.getByRole('button', { name: 'Remove pike' }))
  fill('Target fish', 'carp, common\npike')
  fill('Latitude', '0.0000001')
  engine.routes[edit] = { body: { ...item, latitude: 1e-7, target_fish: ['carp, common', 'pike'] } }
  await user.click(screen.getByText('Save changes'))
  expect(await screen.findByText('Location updated.')).toBeVisible()
  expect([...engine.calls(edit)[0].body.entries()]).toEqual([
    ['latitude', '0.0000001'],
    ['target_fish', 'carp, common'],
    ['target_fish', 'pike'],
  ])
})
it('keeps committed badges and an unfinished entry in a rejected draft', async () => {
  const { user, engine } = await editor()
  engine.routes[edit] = { status: 422 }
  const fish = screen.getByLabelText('Target fish')
  await user.type(fish, 'trout{Enter}bass')
  expect(engine.calls(edit)).toHaveLength(0)
  await user.click(screen.getByText('Save changes'))
  await screen.findByRole('alert')
  expect(engine.calls(edit)[0].body.getAll('target_fish')).toEqual([
    'carp',
    'pike',
    'trout',
    'bass',
  ])
  expect(screen.getByRole('button', { name: 'Remove trout' })).toBeEnabled()
  expect(fish).toHaveValue('bass')
})
it('rejects empty patches and permits cancellation', async () => {
  const { user, engine } = await editor()
  await user.click(screen.getByText('Save changes'))
  expect(screen.getByRole('alert')).toHaveTextContent(/Change at least/)
  await user.click(screen.getByText('Cancel'))
  expect(await screen.findByText('Edit location')).toBeVisible()
  expect(engine.calls(edit)).toHaveLength(0)
})
it('clears the last tags explicitly and checks the saved list', async () => {
  const { user, engine } = await editor()
  await user.click(screen.getByRole('button', { name: 'Remove free' }))
  await user.click(screen.getByRole('button', { name: 'Remove night' }))
  engine.routes[edit] = { body: { ...item, tags: [] } }
  await user.click(screen.getByText('Save changes'))
  expect(await screen.findByText('Location updated.')).toBeVisible()
  expect([...engine.calls(edit)[0].body.entries()]).toEqual([['clear_tags', 'true']])
})
it('does not confirm an image replacement with an unchanged image URL', async () => {
  const { user, engine } = await editor()
  await upload(user, 'Replacement image (optional)')
  engine.routes[edit] = { body: item }
  await user.click(screen.getByText('Save changes'))
  expect(await screen.findByRole('alert')).toHaveTextContent(/not confirmed/)
  expect(screen.queryByText('Location updated.')).toBeNull()
})
it('replaces a photo and releases the preview', async () => {
  const { user, engine } = await editor()
  const revoke = await upload(user, 'Replacement image (optional)')
  engine.routes[edit] = { body: { ...item, image_url: '/uploads/new.png' } }
  await user.click(screen.getByText('Save changes'))
  await screen.findByText('Location updated.')
  expect([...engine.calls(edit)[0].body.keys()]).toEqual(['image'])
  expect(screen.getByAltText(item.name).src).toMatch(/new.png$/)
  expect(revoke).toHaveBeenCalledWith('blob:preview')
})
it.each([
  NETWORK_FAILURE,
  { status: 404 },
  { status: 405 },
  { status: 503 },
  { status: 201, body: { ...item, name: 'New' } },
  { body: item },
  { body: { ...item, id: 2, name: 'New' } },
  { body: { ...item, author_id: 42, name: 'New' } },
])('blocks repeat writes after an unconfirmed edit %#', async (answer) => {
  const { user, engine } = await editor()
  engine.routes[edit] = answer
  fill('Location name', 'New')
  const save = screen.getByText('Save changes')
  await user.click(save)
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(save).toBeDisabled()
  expect(screen.queryByText('Location updated.')).toBeNull()
  expect(engine.calls(edit)).toHaveLength(1)
})
it.each([400, 413, 415, 422])('allows correction after HTTP %i', async (status) => {
  const { user, engine } = await editor()
  engine.routes[edit] = { status }
  fill('Location name', 'New')
  await user.click(screen.getByText('Save changes'))
  expect(await screen.findByRole('alert')).toBeVisible()
  expect(screen.getByText('Save changes')).toBeEnabled()
})
it('refreshes permissions and removes controls on demotion', async () => {
  const { user, engine } = await editor()
  engine.routes[edit] = { status: 403 }
  engine.routes[me] = { body: USER }
  fill('Location name', 'New')
  await user.click(screen.getByText('Save changes'))
  await screen.findByText('reader profile')
  expect(screen.queryByText('Save changes')).toBeNull()
  expect(screen.queryByText('Delete location')).toBeNull()
})
async function openDelete(user) {
  const trigger = await screen.findByText('Delete location')
  const dialog = trigger.nextElementSibling
  dialog.showModal = () => dialog.setAttribute('open', '')
  dialog.close = () => dialog.removeAttribute('open')
  await user.click(trigger)
  return within(screen.getByRole('dialog'))
}
it('identifies the location, supports cancel and waits for a single 204', async () => {
  const { user, engine } = setup()
  const wait = deferred()
  engine.routes[remove] = wait.promise
  const dialog = await openDelete(user)
  expect(dialog.getByText(item.name)).toBeVisible()
  await user.click(dialog.getByText('Cancel'))
  expect(engine.calls(remove)).toHaveLength(0)
  const confirm = (await openDelete(user)).getByText('Confirm deletion')
  act(() => {
    confirm.click()
    confirm.click()
  })
  expect(engine.calls(remove)).toHaveLength(1)
  expect(screen.getByRole('heading', { name: item.name })).toBeVisible()
  wait.resolve({ status: 204 })
  expect(await screen.findByText('Location deleted.')).toBeVisible()
  expect(screen.getByText('Location deleted.')).toHaveFocus()
  expect(screen.queryByText(item.name)).toBeNull()
})
it.each([NETWORK_FAILURE, { status: 200 }, { status: 404 }])(
  'never assumes deletion on unexpected response %#',
  async (answer) => {
    const { user, engine } = setup()
    engine.routes[remove] = answer
    await user.click((await openDelete(user)).getByText('Confirm deletion'))
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.getByText('Delete location')).toBeDisabled()
    expect(screen.queryByText('Location deleted.')).toBeNull()
  },
)
it('blocks submission after the token has changed', async () => {
  const { user, engine } = await editor()
  fill('Location name', 'New')
  storeToken('other', 3600)
  await user.click(screen.getByText('Save changes'))
  expect(engine.calls(edit)).toHaveLength(0)
  expect(screen.getByRole('alert')).toHaveTextContent(/Session changed/)
})
it('ends an expired session without repeating a deletion', async () => {
  const { user, engine } = setup()
  engine.routes[remove] = { status: 401 }
  await user.click((await openDelete(user)).getByText('Confirm deletion'))
  await screen.findByRole('link', { name: 'Sign in' })
  expect(screen.queryByText('Location deleted.')).toBeNull()
  expect(screen.queryByText('Delete location')).toBeNull()
  expect(engine.calls(remove)).toHaveLength(1)
})
it('blocks an invalid optional image even if the text changes are valid', async () => {
  const { user, engine } = await editor()
  fill('Location name', 'New')
  const picker = screen.getByLabelText('Replacement image (optional)')
  await user.upload(picker, new File([], 'empty.png', { type: 'image/png' }))
  await user.click(screen.getByText('Save changes'))
  expect(picker).toHaveFocus()
  expect(picker).toHaveAccessibleDescription(/non-empty/)
  expect(engine.calls(edit)).toHaveLength(0)
})
it('ignores a late response after switching sessions', async () => {
  const { user, engine } = await editor()
  const wait = deferred()
  engine.routes[edit] = wait.promise
  fill('Location name', 'New')
  await user.click(screen.getByText('Save changes'))
  engine.routes[me] = { body: { ...author, id: 10, first_name: 'Other' } }
  storeToken('other', 3600)
  fireEvent(window, new StorageEvent('storage', { key: TOKEN_KEY }))
  await screen.findByText('Other')
  await act(async () => wait.resolve({ body: { ...item, name: 'New' } }))
  expect(screen.queryByText('Location updated.')).toBeNull()
  expect(screen.queryByText('Edit location')).toBeNull()
})

it('keeps creation blank until a map choice and preserves partial manual input', async () => {
  const init = vi.spyOn(L, 'map')
  setup('new')
  const lat = await screen.findByLabelText('Latitude')
  const lon = screen.getByLabelText('Longitude')
  await screen.findByText(/OpenStreetMap contributors/)
  const map = init.mock.results.at(-1).value
  expect(lat.value).toBe('')
  expect(lon.value).toBe('')
  act(() => map.fire('click', { latlng: L.latLng(44.123456789, 20) }))
  expect(lat.value).toBe('44.123456789')
  expect(lon.value).toBe('20')
  fill('Latitude', '-')
  expect(lat.value).toBe('-')
  expect(document.querySelector('.coordinate-pin')).toBeNull()
  fill('Latitude', '91')
  expect(document.querySelector('.coordinate-pin')).toBeNull()
  fill('Latitude', '-0.5')
  expect(document.querySelector('.coordinate-pin')).toBeTruthy()
})
it('initializes the edit marker, synchronizes drag and manual changes and removes the map', async () => {
  const marker = vi.spyOn(L, 'marker')
  const remove = vi.spyOn(L.Map.prototype, 'remove')
  const { user } = await editor()
  await screen.findByText(/OpenStreetMap contributors/)
  const pin = marker.mock.results.at(-1).value
  expect(pin.getLatLng()).toMatchObject({ lat: 0, lng: -180 })
  fill('Longitude', '19.123456789')
  expect(pin.getLatLng().lng).toBe(19.123456789)
  act(() => pin.setLatLng([42, 21]).fire('dragend'))
  expect(screen.getByLabelText('Latitude').value).toBe('42')
  expect(screen.getByLabelText('Longitude').value).toBe('21')
  await user.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(remove).toHaveBeenCalled()
  expect(pin.listens('dragend')).toBe(false)
})

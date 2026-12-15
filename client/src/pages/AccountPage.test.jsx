import { act, fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { it, expect, vi } from 'vitest'
import App from '../App.jsx'
import { storeToken, getToken, TOKEN_KEY } from '../api/http.js'
import { updateProfile } from '../api/profile.js'
import { USER, deferred } from '../test/engine.js'

vi.mock('socket.io-client', async () => {
  const { fakeSocket } = await import('../test/engine.js')
  return { io: (_url, options) => fakeSocket(options) }
})

const reply = (body, status = 200) => Response.json(body, { status })

async function setup(role = 'reader') {
  const user = userEvent.setup()
  window.location.hash = '#/account'
  storeToken('test-session', 3600)
  const write = vi.fn()
  vi.stubGlobal(
    'fetch',
    vi.fn((url, init) =>
      init.method === 'GET' ? Promise.resolve(reply({ ...USER, role })) : write(url, init),
    ),
  )
  render(<App />)
  await screen.findByText(USER.email)
  return { user, write }
}
async function edit(user) {
  await user.click(screen.getByText('Edit profile'))
  fireEvent.change(screen.getByLabelText('First name'), { target: { value: 'Alex' } })
  return screen.getByText('Save changes')
}

it('shows an administrator their own read-only details', async () => {
  await setup('admin')
  expect(screen.getByText('River Lane 3A')).toBeVisible()
  expect(screen.queryByText('Edit profile')).toBeNull()
  expect(screen.queryByText('Change picture')).toBeNull()
})
it('validates personal fields and discards unsaved changes', async () => {
  const { user, write } = await setup()
  const save = await edit(user)
  fireEvent.change(screen.getByLabelText('Date of birth'), { target: { value: '2999-01-01' } })
  await user.clear(screen.getByLabelText('Country'))
  await user.click(save)
  expect(screen.getByText('Must be before today.')).toBeVisible()
  expect(screen.getByText('This field is required.')).toBeVisible()
  expect(write).not.toHaveBeenCalled()
  await user.click(screen.getByText('Cancel'))
  expect(screen.getByText('Ana Ivic')).toBeVisible()
  expect(screen.getByText('Edit profile')).toHaveFocus()
})
it.each(['reader', 'author'])(
  'updates only changed personal fields once and syncs %s navigation',
  async (role) => {
    const { user, write } = await setup(role)
    const wait = deferred()
    write.mockReturnValue(wait.promise)
    const save = await edit(user)
    await user.dblClick(save)
    expect(write).toHaveBeenCalledOnce()
    const [url, init] = write.mock.calls[0]
    expect(url).toBe('/api/users/me')
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body)).toEqual({ first_name: 'Alex' })
    expect(save).toBeDisabled()
    expect(screen.getByText('Ana Ivic')).toBeVisible()
    wait.resolve(reply({ ...USER, role, first_name: 'Alex' }))
    expect(await screen.findByText('Profile updated.')).toBeVisible()
    expect(screen.getByRole('link', { name: 'Alex ' + role + ' profile' })).toBeVisible()
  },
)
it.each([
  [400, 'rejected this request'],
  [404, 'does not support'],
  [500, 'not confirmed'],
  [405, 'does not support'],
  [409, 'another account'],
  [403, 'permission'],
  [503, 'not confirmed'],
  [422, 'Check the submitted'],
  [200, 'not confirmed'],
])('handles HTTP %i without assuming success', async (status, text) => {
  const { user, write } = await setup()
  write.mockResolvedValue(reply({ ...USER, id: 12 }, status))
  await user.click(await edit(user))
  expect(await screen.findByText(new RegExp(text))).toBeVisible()
  expect(screen.getByLabelText('First name')).toHaveValue('Alex')
  expect(screen.getByText('Ana Ivic')).toBeVisible()
})
it('ignores a delayed response after cancellation', async () => {
  const { user, write } = await setup()
  const wait = deferred()
  write.mockReturnValue(wait.promise)
  await user.click(await edit(user))
  await user.click(screen.getByText('Stop waiting'))
  expect(write.mock.calls[0][1].signal.aborted).toBe(true)
  await act(async () => wait.resolve(reply({ ...USER, first_name: 'Alex' })))
  expect(screen.getByText('Ana Ivic')).toBeVisible()
  expect(screen.queryByText('Profile updated.')).toBeNull()
})
it.each([200, 413, 404, 409])('handles multipart avatar response %i', async (status) => {
  const { user, write } = await setup()
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  write.mockResolvedValue(reply({ ...USER, avatar_url: '/uploads/test.png' }, status))
  await user.click(screen.getByText('Change picture'))
  const submit = screen.getByText('Upload picture')
  expect(submit).toBeDisabled()
  const file = new File(['test'], 'new.png', { type: 'image/png' })
  await user.upload(screen.getByLabelText('New profile picture'), file)
  expect(screen.getByAltText('New profile picture preview')).toBeVisible()
  await user.click(submit)
  const [url, init] = write.mock.calls[0]
  expect(url).toBe('/api/users/me/avatar')
  expect(init.method).toBe('PUT')
  expect([...init.body.keys()]).toEqual(['image'])
  expect(init.body.get('image')).toBe(file)
  expect(init.headers).not.toHaveProperty('Content-Type')
  if (status === 200) {
    expect(await screen.findByText('Profile picture updated.')).toBeVisible()
    expect(screen.getByAltText('Profile picture').src).toMatch(/uploads\/test.png$/)
    expect(revoke).toHaveBeenCalledWith('blob:preview')
  } else {
    expect(await screen.findByRole('alert')).toBeVisible()
    expect(screen.queryByAltText('Profile picture')).toBeNull()
    await user.click(screen.getByText('Cancel'))
    expect(revoke).toHaveBeenCalledWith('blob:preview')
  }
})

it('rejects protected fields before sending a PATCH', async () => {
  const { write } = await setup()
  for (const name of ['role', 'id', 'created_at', 'avatar_url', 'password']) {
    expect(() => updateProfile({ first_name: 'Alex', [name]: 'test' })).toThrow(
      'Invalid profile fields',
    )
  }
  expect(write).not.toHaveBeenCalled()
})

it.each([
  [202, {}],
  [200, { role: 'admin' }],
  [200, { created_at: '2025-01-01T00:00:00Z' }],
  [200, { first_name: USER.first_name }],
  [200, { extra: true }],
])('rejects unconfirmed HTTP %i responses with %j', async (status, extra) => {
  const { user, write } = await setup()
  write.mockResolvedValue(reply({ ...USER, first_name: 'Alex', ...extra }, status))
  await user.click(await edit(user))
  expect(await screen.findByRole('alert')).toHaveTextContent('not confirmed')
  expect(screen.getByRole('link', { name: 'Ana reader profile' })).toBeVisible()
})

it('retains the draft on network failure', async () => {
  const { user, write } = await setup()
  write.mockRejectedValue(new TypeError('offline'))
  await user.click(await edit(user))
  expect(await screen.findByRole('alert')).toHaveTextContent('not confirmed')
  expect(screen.getByLabelText('First name')).toHaveValue('Alex')
})

it('ends the session on a current-token 401', async () => {
  const { user, write } = await setup()
  write.mockResolvedValue(reply({}, 401))
  await user.click(await edit(user))
  expect(await screen.findByLabelText('Password')).toBeVisible()
  expect(getToken()).toBeNull()
})

it('rechecks database permissions after a 403', async () => {
  const { user, write } = await setup()
  const save = await edit(user)
  write.mockImplementation(() => {
    fetch.mockResolvedValueOnce(reply({ ...USER, role: 'admin' }))
    return Promise.resolve(reply({}, 403))
  })
  await user.click(save)
  expect(await screen.findByText('admin account')).toBeVisible()
  expect(screen.queryByText('Edit profile')).toBeNull()
})

it('does not send an old draft with another session token', async () => {
  const { user, write } = await setup()
  const save = await edit(user)
  storeToken('another-session', 3600)
  await user.click(save)
  expect(write).not.toHaveBeenCalled()
  expect(screen.getByRole('alert')).toBeVisible()
})

it('discards a delayed response when another tab switches accounts', async () => {
  const { user, write } = await setup()
  const wait = deferred()
  write.mockReturnValue(wait.promise)
  await user.click(await edit(user))
  fetch.mockResolvedValueOnce(reply({ ...USER, id: 8, first_name: 'Taylor' }))
  storeToken('another-session', 3600)
  await act(async () => window.dispatchEvent(new StorageEvent('storage', { key: TOKEN_KEY })))
  await act(async () => wait.resolve(reply({ ...USER, first_name: 'Alex' })))
  expect(screen.getByText('Taylor Ivic')).toBeVisible()
  expect(screen.queryByText('Profile updated.')).toBeNull()
})

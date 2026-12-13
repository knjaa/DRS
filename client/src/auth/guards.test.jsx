import { render, screen } from '@testing-library/react'
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { storeToken } from '../api/http.js'
import { fakeEngine, USER } from '../test/engine.js'
import { AuthProvider, ROLES, useAuth } from './AuthContext.jsx'
import { RequireAuth } from './guards.jsx'

vi.mock('../api/socket.js', () => ({
  socket: { on: vi.fn(), off: vi.fn(), connect: vi.fn() },
  reconnectSocket: vi.fn(),
  retrySocket: vi.fn(),
  closeSocket: vi.fn(),
}))

// The token claims to be an admin's. Only the Engine's answer may count.
const claims = btoa(JSON.stringify({ sub: '7', role: 'admin' }))

function renderAs(role, roles) {
  fakeEngine({ 'GET /users/me': { body: { ...USER, role } } })
  if (role) storeToken(`header.${claims}.signature`, 3600)
  render(
    <MemoryRouter initialEntries={['/secret']}>
      <AuthProvider>
        <Routes>
          <Route path="/" element={<p>home</p>} />
          <Route path="/login" element={<p>login page</p>} />
          <Route element={<RequireAuth roles={roles} />}>
            <Route path="/secret" element={<p>secret</p>} />
          </Route>
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  )
}

describe('RequireAuth', () => {
  it('sends anonymous visitors to the login page', async () => {
    renderAs(null)
    expect(await screen.findByText('login page')).toBeInTheDocument()
  })

  it.each(Object.values(ROLES))('lets a signed-in %s through without roles', async (role) => {
    renderAs(role)
    expect(await screen.findByText('secret')).toBeInTheDocument()
  })

  it.each([
    ['reader', [ROLES.READER]],
    ['author', [ROLES.AUTHOR]],
    ['admin', [ROLES.ADMIN]],
    ['author', [ROLES.READER, ROLES.AUTHOR]],
  ])('lets a %s through to %s', async (role, roles) => {
    renderAs(role, roles)
    expect(await screen.findByText('secret')).toBeInTheDocument()
  })

  it.each([
    ['reader', [ROLES.AUTHOR]],
    ['reader', [ROLES.ADMIN]],
    ['author', [ROLES.ADMIN]],
    ['admin', [ROLES.AUTHOR]], // roles are not ranked
    ['superuser', [ROLES.ADMIN]],
  ])('shows a %s the forbidden state for %s', async (role, roles) => {
    renderAs(role, roles)
    expect(await screen.findByText('You don’t have access to this page')).toBeInTheDocument()
    expect(screen.getByText(new RegExp(`“${role}”`))).toBeInTheDocument()
    expect(screen.queryByText('secret')).not.toBeInTheDocument()
  })
})

it('useAuth() outside the provider is an error', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const Lost = () => useAuth().status
  const router = createMemoryRouter([{ path: '/', element: <Lost />, errorElement: <p>caught</p> }])
  render(<RouterProvider router={router} />)
  expect(screen.getByText('caught')).toBeInTheDocument()
})

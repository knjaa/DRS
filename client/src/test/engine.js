// Test doubles for the Engine: fetch routes and the Socket.IO transport. Tests that use them
// run the real src/api/http.js and src/api/socket.js.
import { vi } from 'vitest'

export const USER = {
  id: 7,
  first_name: 'Ana',
  last_name: 'Ivic',
  avatar_url: null,
  email: 'ana@example.org',
  date_of_birth: '1999-01-09',
  gender: 'female',
  country: 'Serbia',
  street: 'River Lane',
  street_number: '3A',
  role: 'reader',
  created_at: '2026-10-01T10:00:00Z',
}
export const TOKEN = { access_token: 'jwt-1', token_type: 'Bearer', expires_in: 3600 }
export const UNAUTHORIZED = { status: 401, body: { error: 'Bad token.', code: 'unauthorized' } }
export const DOWN = { status: 503, body: { error: 'Unavailable.', code: 'service_unavailable' } }
export const NETWORK_FAILURE = new TypeError('Failed to fetch')

/** An answer that a test releases when it wants to. */
export function deferred() {
  let resolve
  const promise = new Promise((done) => (resolve = done))
  return { promise, resolve }
}

/**
 * Stub fetch with `{ 'GET /users/me': answer }`. An answer is `{ status, body, headers }`, an
 * Error (network failure) or a promise of either. The returned `routes` can be changed during a
 * test; `calls(route)` lists the requests.
 */
export function fakeEngine(routes) {
  const requests = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url, init) => {
      const route = `${init.method} ${url.replace('/api', '')}`
      const payload = init.body instanceof FormData ? init.body : init.body && JSON.parse(init.body)
      requests.push({ route, headers: init.headers, body: payload })
      if (!(route in routes)) throw new Error(`unexpected request: ${route}`)
      const answer = await routes[route]
      if (answer instanceof Error) throw answer
      const { status = 200, body, headers = {} } = answer
      return new Response(body === undefined ? null : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', ...headers },
      })
    }),
  )
  return { routes, calls: (route) => requests.filter((request) => request.route === route) }
}

/** Stands in for the socket returned by io(), including when the library gives up. */
export function fakeSocket(options) {
  const handlers = new Map()
  const listeners = (event) => handlers.get(event) ?? []
  const socket = {
    active: false,
    connected: false,
    id: undefined,
    attempts: [], // the auth payload of every connection attempt
    listeners,
    on: (event, fn) => handlers.set(event, [...listeners(event), fn]),
    off: (event, fn) =>
      handlers.set(
        event,
        listeners(event).filter((other) => other !== fn),
      ),
    fire: (event, ...args) => listeners(event).forEach((fn) => fn(...args)),
    connect() {
      if (socket.connected) return
      socket.active = true
      options.auth((auth) => socket.attempts.push(auth))
    },
    disconnect() {
      const wasConnected = socket.connected
      socket.active = socket.connected = false
      if (wasConnected) socket.fire('disconnect', 'io client disconnect')
    },
    // --- what the Engine does ---
    accept() {
      socket.connected = true
      socket.id = `sid-${socket.attempts.length}`
      const authenticated = 'token' in socket.attempts.at(-1)
      socket.fire('system:hello', { sid: socket.id, authenticated })
      socket.fire('connect')
    },
    refuse(message) {
      socket.active = socket.connected = false
      socket.fire('connect_error', new Error(message))
    },
    kick() {
      socket.active = socket.connected = false
      socket.fire('disconnect', 'io server disconnect')
    },
  }
  return socket
}

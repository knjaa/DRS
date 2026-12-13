// Single shared Socket.IO connection to the Engine (real-time events).
import { io } from 'socket.io-client'
import { getToken } from './http.js'

const API_BASE = import.meta.env.VITE_API_BASE || undefined

export const socket = io(API_BASE, {
  autoConnect: false,
  // Evaluated on every (re)connect, so the Engine always sees the *current* token and puts the
  // socket into user/admin/location rooms from the current database state.
  auth: (cb) => cb(getToken() ? { token: getToken() } : {}),
})

// socket.io-client retries lost transports by itself (socket.active stays true). It gives up in
// two cases, which are handled here: the Engine closed the connection because the user's
// authorisation changed (logout, role change, expired token), or it refused the connection.
// The first retry is immediate, later ones back off, so a connection that keeps being closed
// cannot turn into a tight loop.
const MAX_RETRY_DELAY = 30_000
const STABLE_AFTER = 10_000

let retryTimer = null
let retries = 0
let connectedAt = 0
let interrupted = false // wanted, but currently neither connected nor retried by the library

function stopRetrying() {
  clearTimeout(retryTimer)
  retryTimer = null
  retries = 0
  interrupted = false
}

/** Connect again after a forced disconnect or a refusal, with back-off. */
export function retrySocket() {
  if (retryTimer !== null || socket.active) return
  interrupted = true
  const delay = retries === 0 ? 0 : Math.min(1000 * 2 ** (retries - 1), MAX_RETRY_DELAY)
  retries += 1
  if (delay === 0) {
    socket.connect()
    return
  }
  retryTimer = setTimeout(() => {
    retryTimer = null
    socket.connect()
  }, delay)
}

socket.on('connect', () => {
  connectedAt = Date.now()
  interrupted = false
})

socket.on('disconnect', (reason) => {
  if (connectedAt && Date.now() - connectedAt >= STABLE_AFTER) retries = 0
  if (reason === 'io server disconnect') retrySocket()
})

socket.on('connect_error', (error) => {
  if (socket.active) return // transport failure: the library keeps retrying
  interrupted = true
  // A rejected token must not be retried blindly: AuthProvider checks the session first.
  if (error.message !== 'unauthorized') retrySocket()
})

// Call after the stored token changes (login, logout) to re-authenticate the connection.
export function reconnectSocket() {
  if (!socket.active && !interrupted) return
  stopRetrying()
  socket.disconnect()
  socket.connect()
}

/** Disconnect and cancel any pending retry. */
export function closeSocket() {
  stopRetrying()
  socket.disconnect()
}

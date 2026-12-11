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

// The Engine disconnects a user's sockets when their authorisation changes (logout, role change,
// account deletion). socket.io-client does not reconnect after a server-initiated disconnect, so
// reconnect here; the Engine then re-authorises (or refuses a revoked token with connect_error).
socket.on('disconnect', (reason) => {
  if (reason === 'io server disconnect') socket.connect()
})

// Call after the stored token changes (login, logout) to re-authenticate an active connection.
export function reconnectSocket() {
  if (!socket.active) return
  socket.disconnect()
  socket.connect()
}

// Single shared Socket.IO connection to the Engine (real-time events).
import { io } from 'socket.io-client'
import { getToken } from './http.js'

const API_BASE = import.meta.env.VITE_API_BASE || undefined

export const socket = io(API_BASE, {
  autoConnect: false,
  // The token lets the Engine put this socket into user/admin/location rooms.
  auth: (cb) => cb(getToken() ? { token: getToken() } : {}),
})

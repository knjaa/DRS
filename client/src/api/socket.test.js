import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => {
    const handlers = {}
    return {
      active: false,
      on: vi.fn((event, fn) => (handlers[event] = fn)),
      connect: vi.fn(),
      disconnect: vi.fn(),
      fire: (event, ...args) => handlers[event]?.(...args),
    }
  }),
}))

const { io } = await import('socket.io-client')
const { socket, reconnectSocket } = await import('./socket.js')

describe('shared Socket.IO client', () => {
  const [url, options] = io.mock.calls[0]

  beforeEach(() => {
    socket.connect.mockClear()
    socket.disconnect.mockClear()
    socket.active = false
  })

  it('is created once, same-origin, and does not connect on import', () => {
    expect(io).toHaveBeenCalledTimes(1)
    expect(url).toBeUndefined()
    expect(options.autoConnect).toBe(false)
    expect(socket.connect).not.toHaveBeenCalled()
  })

  it('sends no auth payload for anonymous users', () => {
    const cb = vi.fn()
    options.auth(cb)
    expect(cb).toHaveBeenCalledWith({})
  })

  it('sends the token that is current at each (re)connect', () => {
    const cb = vi.fn()
    localStorage.setItem('token', 'jwt-abc')
    options.auth(cb)
    localStorage.setItem('token', 'jwt-new')
    options.auth(cb)
    expect(cb.mock.calls).toEqual([[{ token: 'jwt-abc' }], [{ token: 'jwt-new' }]])
  })

  it('reconnects after the Engine forces a disconnect (re-authorisation)', () => {
    socket.fire('disconnect', 'io server disconnect')
    expect(socket.connect).toHaveBeenCalledTimes(1)
  })

  it.each(['io client disconnect', 'transport close', 'ping timeout'])(
    'leaves "%s" to the client or the built-in reconnection',
    (reason) => {
      socket.fire('disconnect', reason)
      expect(socket.connect).not.toHaveBeenCalled()
    },
  )

  it('reconnectSocket() re-authenticates an active connection', () => {
    socket.active = true
    reconnectSocket()
    expect(socket.disconnect).toHaveBeenCalledTimes(1)
    expect(socket.connect).toHaveBeenCalledTimes(1)
    expect(socket.disconnect.mock.invocationCallOrder[0]).toBeLessThan(
      socket.connect.mock.invocationCallOrder[0],
    )
  })

  it('reconnectSocket() does not open a connection nobody asked for', () => {
    reconnectSocket()
    expect(socket.disconnect).not.toHaveBeenCalled()
    expect(socket.connect).not.toHaveBeenCalled()
  })
})

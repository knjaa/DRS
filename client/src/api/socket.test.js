import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
const { closeSocket, socket, reconnectSocket } = await import('./socket.js')

describe('shared Socket.IO client', () => {
  const [url, options] = io.mock.calls[0]

  beforeEach(() => {
    closeSocket() // forget retries of the previous test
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

  describe('retries', () => {
    beforeEach(() => vi.useFakeTimers())
    afterEach(() => vi.useRealTimers())

    it('backs off when the Engine keeps closing the connection', () => {
      socket.connect.mockImplementation(() => {
        socket.fire('connect')
        socket.fire('disconnect', 'io server disconnect')
      })
      socket.fire('disconnect', 'io server disconnect')
      vi.advanceTimersByTime(120_000)
      socket.connect.mockImplementation(() => {})
      // After 0, 1, 3, 7, 15, 31, 61 and 91 seconds.
      expect(socket.connect).toHaveBeenCalledTimes(8)
    })

    it('reconnects immediately again after a stable connection', () => {
      socket.fire('disconnect', 'io server disconnect')
      socket.fire('connect')
      vi.advanceTimersByTime(10_000)
      socket.fire('disconnect', 'io server disconnect')
      expect(socket.connect).toHaveBeenCalledTimes(2)
    })

    it('retries when the Engine could not verify the token', () => {
      socket.fire('connect_error', new Error('authentication unavailable'))
      socket.fire('connect_error', new Error('authentication unavailable'))
      expect(socket.connect).toHaveBeenCalledTimes(1)
      vi.advanceTimersByTime(1000)
      expect(socket.connect).toHaveBeenCalledTimes(2)
    })

    it('does not retry a rejected token, but reconnects once the token changed', () => {
      socket.fire('connect_error', new Error('unauthorized'))
      vi.advanceTimersByTime(120_000)
      expect(socket.connect).not.toHaveBeenCalled()
      reconnectSocket()
      expect(socket.connect).toHaveBeenCalledTimes(1)
    })

    it('leaves transport failures to the library', () => {
      socket.active = true
      socket.fire('connect_error', new Error('xhr poll error'))
      vi.advanceTimersByTime(120_000)
      expect(socket.connect).not.toHaveBeenCalled()
    })

    it('closeSocket() cancels a pending retry', () => {
      socket.fire('disconnect', 'io server disconnect')
      socket.fire('disconnect', 'io server disconnect')
      closeSocket()
      vi.advanceTimersByTime(120_000)
      expect(socket.connect).toHaveBeenCalledTimes(1)
      expect(socket.disconnect).toHaveBeenCalledTimes(1)
    })
  })
})

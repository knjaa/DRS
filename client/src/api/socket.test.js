import { describe, expect, it, vi } from 'vitest'

vi.mock('socket.io-client', () => ({
  io: vi.fn(() => ({ fake: 'socket' })),
}))

const { io } = await import('socket.io-client')
const { socket } = await import('./socket.js')

describe('shared Socket.IO client', () => {
  const [url, options] = io.mock.calls[0]

  it('is created once, same-origin, and does not connect on import', () => {
    expect(io).toHaveBeenCalledTimes(1)
    expect(socket).toEqual({ fake: 'socket' })
    expect(url).toBeUndefined()
    expect(options.autoConnect).toBe(false)
  })

  it('sends no auth payload for anonymous users', () => {
    const cb = vi.fn()
    options.auth(cb)
    expect(cb).toHaveBeenCalledWith({})
  })

  it('sends the current JWT on every (re)connect', () => {
    const cb = vi.fn()
    localStorage.setItem('token', 'jwt-abc')
    options.auth(cb)
    expect(cb).toHaveBeenCalledWith({ token: 'jwt-abc' })
  })
})

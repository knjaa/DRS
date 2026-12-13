import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App.jsx'
import { api } from './api/http.js'
import { socket } from './api/socket.js'

vi.mock('./api/http.js', async (importOriginal) => ({ ...(await importOriginal()), api: vi.fn() }))

// Minimal stand-in for the shared Socket.IO client: records handlers so tests can push events.
// Both the session (AuthProvider) and the diagnostics page listen to system:hello.
vi.mock('./api/socket.js', () => {
  const handlers = new Set()
  return {
    reconnectSocket: vi.fn(),
    retrySocket: vi.fn(),
    closeSocket: () => socket.disconnect(),
    socket: {
      handlers,
      on: vi.fn((event, fn) => handlers.add({ event, fn })),
      off: vi.fn((event, fn) =>
        handlers.forEach((entry) => {
          if (entry.event === event && entry.fn === fn) handlers.delete(entry)
        }),
      ),
      connect: vi.fn(),
      disconnect: vi.fn(),
      serverEmit(event, payload) {
        handlers.forEach((entry) => entry.event === event && entry.fn(payload))
      },
    },
  }
})

const healthy = { status: 'ok', checks: { database: 'ok', redis: 'ok', workers: 1 } }

function mockEngine({ health = healthy, ping = { job_id: 'job-1', nonce: 'n1' } } = {}) {
  api.mockImplementation((path) => {
    if (path === '/health') {
      return health instanceof Error ? Promise.reject(health) : Promise.resolve(health)
    }
    if (path === '/system/ping') return Promise.resolve(ping)
    return Promise.reject(new Error(`unexpected path ${path}`))
  })
}

describe('App (diagnostics page)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    socket.handlers.clear()
    window.location.hash = '#/diagnostics'
  })

  it('shows the Engine health report', async () => {
    mockEngine()
    render(<App />)

    expect(screen.getByTestId('health')).toHaveTextContent('loading…')
    await waitFor(() => expect(screen.getByTestId('health')).toHaveTextContent('"status": "ok"'))
    expect(api).toHaveBeenCalledWith('/health', { acceptStatuses: [503] })
  })

  it('reports the Engine as unreachable when the health request fails', async () => {
    mockEngine({ health: new Error('Failed to fetch') })
    render(<App />)

    await waitFor(() =>
      expect(screen.getByTestId('health')).toHaveTextContent('"status": "unreachable"'),
    )
    expect(screen.getByTestId('health')).toHaveTextContent('Failed to fetch')
  })

  it('keeps the ping button disabled until the socket greets us', async () => {
    mockEngine()
    render(<App />)

    expect(socket.connect).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: 'Ping worker' })).toBeDisabled()
    expect(screen.getByText('Socket: connecting…')).toBeInTheDocument()

    act(() => socket.serverEmit('system:hello', { sid: 'sid-42', authenticated: false }))

    expect(screen.getByRole('button', { name: 'Ping worker' })).toBeEnabled()
    expect(screen.getByText('connected (sid-42)')).toBeInTheDocument()
    expect(screen.getByText('system:hello')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('health')).toHaveTextContent('"status": "ok"'))
  })

  it('enqueues a ping with the socket id and shows the worker pong', async () => {
    const user = userEvent.setup()
    mockEngine()
    render(<App />)
    act(() => socket.serverEmit('system:hello', { sid: 'sid-42' }))

    await user.click(screen.getByRole('button', { name: 'Ping worker' }))

    expect(api).toHaveBeenCalledWith('/system/ping', { method: 'POST', body: { sid: 'sid-42' } })
    expect(await screen.findByText('POST /api/system/ping')).toBeInTheDocument()

    act(() => socket.serverEmit('system:pong', { pong: 'n1', worker_pid: 7 }))

    const items = screen.getAllByRole('listitem')
    expect(items[0]).toHaveTextContent('system:pong')
    expect(items[0]).toHaveTextContent('"pong":"n1"')
  })

  it('removes its listeners and disconnects on unmount', async () => {
    mockEngine()
    const { unmount } = render(<App />)
    await waitFor(() => expect(screen.getByTestId('health')).toHaveTextContent('"status": "ok"'))

    unmount()

    expect(socket.off).toHaveBeenCalledWith('system:hello', expect.any(Function))
    expect(socket.off).toHaveBeenCalledWith('system:pong', expect.any(Function))
    expect(socket.disconnect).toHaveBeenCalledTimes(1)
    expect(socket.handlers.size).toBe(0)
  })
})

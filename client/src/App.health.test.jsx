// App + the real REST client (only fetch is stubbed): the health dashboard must keep showing
// a degraded report even though the REST client treats 503 as an error by default.
import { render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import App from './App.jsx'

vi.mock('./api/socket.js', () => ({
  socket: { on: vi.fn(), off: vi.fn(), connect: vi.fn(), disconnect: vi.fn() },
  closeSocket: vi.fn(),
}))

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('App health dashboard with the real REST client', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn())
    window.location.hash = '#/diagnostics'
  })

  it('shows the degraded report the Engine returns with 503', async () => {
    fetch.mockResolvedValue(
      jsonResponse(503, {
        status: 'degraded',
        checks: { database: 'ok', migrations: 'pending', redis: 'ok', workers: 1 },
      }),
    )
    render(<App />)

    const health = screen.getByTestId('health')
    await waitFor(() => expect(health).toHaveTextContent('"status": "degraded"'))
    expect(health).toHaveTextContent('"migrations": "pending"')
    expect(fetch).toHaveBeenCalledWith('/api/health', expect.objectContaining({ method: 'GET' }))
  })

  it('shows the Engine as unreachable on a network failure', async () => {
    fetch.mockRejectedValue(new TypeError('Failed to fetch'))
    render(<App />)

    const health = screen.getByTestId('health')
    await waitFor(() => expect(health).toHaveTextContent('"status": "unreachable"'))
    expect(health).toHaveTextContent('Network error')
  })
})

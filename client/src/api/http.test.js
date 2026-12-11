import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api, getToken } from './http.js'

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: `status ${status}`,
    json: () => Promise.resolve(body),
  }
}

describe('api()', () => {
  let fetchMock

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  it('sends a GET to /api<path> without body or auth headers by default', async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { status: 'ok' }))

    await expect(api('/health')).resolves.toEqual({ status: 'ok' })

    expect(fetchMock).toHaveBeenCalledWith('/api/health', {
      method: 'GET',
      headers: {},
      body: undefined,
    })
  })

  it('serialises the body as JSON and sets Content-Type', async () => {
    fetchMock.mockResolvedValue(jsonResponse(202, { job_id: 'j1' }))

    await api('/system/ping', { method: 'POST', body: { sid: 'abc' } })

    const [, init] = fetchMock.mock.calls[0]
    expect(init.method).toBe('POST')
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(init.body).toBe(JSON.stringify({ sid: 'abc' }))
  })

  it('adds the stored JWT as a Bearer token and lets callers add headers', async () => {
    localStorage.setItem('token', 'jwt-123')
    fetchMock.mockResolvedValue(jsonResponse(200, {}))

    await api('/me', { headers: { 'X-Trace': 't1' } })

    expect(getToken()).toBe('jwt-123')
    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers).toEqual({ Authorization: 'Bearer jwt-123', 'X-Trace': 't1' })
  })

  it('throws an error carrying status and payload for failed requests', async () => {
    fetchMock.mockResolvedValue(jsonResponse(404, { error: 'job not found' }))

    await expect(api('/system/jobs/missing')).rejects.toMatchObject({
      message: 'job not found',
      status: 404,
      data: { error: 'job not found' },
    })
  })

  it('falls back to statusText when the error response is not JSON', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      json: () => Promise.reject(new SyntaxError('not json')),
    })

    await expect(api('/boom')).rejects.toMatchObject({
      message: 'Internal Server Error',
      status: 500,
      data: null,
    })
  })

  it('returns the payload of a 503 so a degraded health report can be shown', async () => {
    const degraded = { status: 'degraded', checks: { database: 'error: OperationalError' } }
    fetchMock.mockResolvedValue(jsonResponse(503, degraded))

    await expect(api('/health')).resolves.toEqual(degraded)
  })
})

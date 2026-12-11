import { beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError, getToken } from './http.js'

function response(status, body, { contentType = 'application/json', statusText } = {}) {
  const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: statusText ?? `status ${status}`,
    headers: new Headers(contentType ? { 'content-type': contentType } : {}),
    text: () => Promise.resolve(text),
  }
}

describe('api()', () => {
  let fetchMock

  beforeEach(() => {
    fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
  })

  it('sends a GET to /api<path> without body or auth headers by default', async () => {
    fetchMock.mockResolvedValue(response(200, { status: 'ok' }))

    await expect(api('/health')).resolves.toEqual({ status: 'ok' })

    expect(fetchMock).toHaveBeenCalledWith('/api/health', {
      method: 'GET',
      headers: {},
      body: undefined,
      signal: undefined,
    })
  })

  it('serialises plain objects as JSON and sets Content-Type', async () => {
    fetchMock.mockResolvedValue(response(202, { job_id: 'j1' }))

    await api('/system/ping', { method: 'POST', body: { sid: 'abc' } })

    const [, init] = fetchMock.mock.calls[0]
    expect(init.method).toBe('POST')
    expect(init.headers['Content-Type']).toBe('application/json')
    expect(init.body).toBe(JSON.stringify({ sid: 'abc' }))
  })

  it('passes FormData through untouched so the browser sets the multipart boundary', async () => {
    localStorage.setItem('token', 'jwt-123')
    fetchMock.mockResolvedValue(response(201, { id: 7 }))
    const form = new FormData()
    form.append('title', 'Som 12 kg')
    form.append('image', new Blob(['png-bytes'], { type: 'image/png' }), 'catch.png')

    await expect(api('/catches', { method: 'POST', body: form })).resolves.toEqual({ id: 7 })

    const [, init] = fetchMock.mock.calls[0]
    expect(init.body).toBe(form)
    expect(init.headers).toEqual({ Authorization: 'Bearer jwt-123' })
    expect(Object.keys(init.headers).map((h) => h.toLowerCase())).not.toContain('content-type')
  })

  it('adds the stored JWT as a Bearer token and lets callers add headers', async () => {
    localStorage.setItem('token', 'jwt-123')
    fetchMock.mockResolvedValue(response(200, {}))

    await api('/me', { headers: { 'X-Trace': 't1' } })

    expect(getToken()).toBe('jwt-123')
    const [, init] = fetchMock.mock.calls[0]
    expect(init.headers).toEqual({ Authorization: 'Bearer jwt-123', 'X-Trace': 't1' })
  })

  it.each([
    ['204 No Content', response(204, undefined, { contentType: null })],
    ['200 with an empty body', response(200, '')],
  ])('resolves with null for %s', async (_label, res) => {
    fetchMock.mockResolvedValue(res)
    await expect(api('/favorites/3', { method: 'DELETE' })).resolves.toBeNull()
  })

  it('returns non-JSON bodies as text', async () => {
    fetchMock.mockResolvedValue(response(200, 'pong', { contentType: 'text/plain' }))
    await expect(api('/text')).resolves.toBe('pong')
  })

  it('throws ApiError carrying status and payload for failed requests', async () => {
    fetchMock.mockResolvedValue(response(404, { error: 'job not found' }))

    const error = await api('/system/jobs/missing').catch((e) => e)

    expect(error).toBeInstanceOf(ApiError)
    expect(error).toMatchObject({
      name: 'ApiError',
      message: 'job not found',
      status: 404,
      data: { error: 'job not found' },
    })
  })

  it('falls back to statusText when the error body is not JSON', async () => {
    fetchMock.mockResolvedValue(
      response(502, '<html>Bad Gateway</html>', {
        contentType: 'text/html',
        statusText: 'Bad Gateway',
      }),
    )

    await expect(api('/boom')).rejects.toMatchObject({
      message: 'Bad Gateway',
      status: 502,
      data: '<html>Bad Gateway</html>',
    })
  })

  it('treats 503 as an error by default', async () => {
    const degraded = { status: 'degraded', checks: { database: 'error: OperationalError' } }
    fetchMock.mockResolvedValue(response(503, degraded, { statusText: 'Service Unavailable' }))

    await expect(api('/locations')).rejects.toMatchObject({ status: 503, data: degraded })
  })

  it('resolves with the payload of explicitly accepted statuses (degraded health report)', async () => {
    const degraded = { status: 'degraded', checks: { redis: 'error: ConnectionError' } }
    fetchMock.mockResolvedValue(response(503, degraded))

    await expect(api('/health', { acceptStatuses: [503] })).resolves.toEqual(degraded)
  })

  it('reports network failures as ApiError with status 0', async () => {
    const cause = new TypeError('Failed to fetch')
    fetchMock.mockRejectedValue(cause)

    const error = await api('/health').catch((e) => e)

    expect(error).toBeInstanceOf(ApiError)
    expect(error.status).toBe(0)
    expect(error.data).toBeNull()
    expect(error.cause).toBe(cause)
  })

  it('lets aborts propagate unchanged', async () => {
    const abort = new DOMException('aborted', 'AbortError')
    fetchMock.mockRejectedValue(abort)
    const controller = new AbortController()

    await expect(api('/health', { signal: controller.signal })).rejects.toBe(abort)
    expect(fetchMock.mock.calls[0][1].signal).toBe(controller.signal)
  })

  it('reports a connection dropped while reading the body as a network error', async () => {
    fetchMock.mockResolvedValue({
      ...response(200, {}),
      text: () => Promise.reject(new TypeError('network error')),
    })

    await expect(api('/health')).rejects.toMatchObject({ name: 'ApiError', status: 200 })
  })
})

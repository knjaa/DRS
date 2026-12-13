import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import revision from '../../api/revision.js'

const sha = 'ABC123de'.repeat(5)
const nonce = 'aB01'.repeat(8)
const valid = `?nonce=${nonce}`

beforeEach(() => {
  vi.stubEnv('VERCEL_GIT_COMMIT_SHA', sha)
  vi.stubEnv('VITE_VERCEL_GIT_COMMIT_SHA', 'f'.repeat(40))
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

function invoke(query, method = 'GET') {
  const headers = {}
  const response = {
    status: 200,
    setHeader(key, value) {
      headers[key] = value
    },
    writeHead(status) {
      this.status = status
      return this
    },
    end: vi.fn(),
  }
  revision({ method, url: '/api/revision' + query }, response)
  for (const key of ['Cache-Control', 'CDN-Cache-Control', 'Vercel-CDN-Cache-Control']) {
    expect(headers[key]).toBe('no-store')
  }
  expect(response.end).toHaveBeenCalledTimes(1)
  const body = response.end.mock.calls[0][0]
  if (response.status !== 200) expect(body).toBeUndefined()
  return { status: response.status, headers, body }
}

it('returns only the runtime SHA, current UTC timestamp and exact request nonce', () => {
  vi.useFakeTimers()
  for (const value of [nonce, nonce.toLowerCase()]) {
    vi.advanceTimersByTime(1000)
    const { status, headers, body } = invoke(`?nonce=${value}`)
    expect(status).toBe(200)
    expect(headers['Content-Type']).toBe('application/json')
    expect(JSON.parse(body)).toStrictEqual({
      commit_sha: sha.toLowerCase(),
      timestamp: new Date().toISOString(),
      nonce: value,
    })
  }
})

it.each([undefined, '', 'private-sentinel', 'g'.repeat(40), sha + '\n', sha.slice(1)])(
  'fails closed without exposing invalid system metadata (%s)',
  (value) => {
    vi.stubEnv('VERCEL_GIT_COMMIT_SHA', value)
    expect(invoke(valid).status).toBe(503)
  },
)

it.each([
  '',
  '?nonce=',
  '?nonce=xyz',
  '?nonce=' + 'z'.repeat(32),
  valid.slice(0, -1),
  valid + '1',
  valid + '%0A',
  valid + '&nonce=' + nonce,
  valid + '&%6Eonce=',
  valid + '&other=1',
  '?other=' + nonce,
])('rejects an invalid or ambiguous query (%s)', (query) => {
  expect(invoke(query).status).toBe(400)
})

it.each(['HEAD', 'OPTIONS', 'POST', 'PUT', 'DELETE', 'PATCH'])('rejects %s', (method) => {
  const { status, headers } = invoke(valid, method)
  expect(status).toBe(405)
  expect(headers.Allow).toBe('GET')
})

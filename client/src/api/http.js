// REST client. Every Engine call goes through here so the JWT header, request encoding and
// error handling live in one place.
import { readStored } from '../storage.js'

const API_BASE = import.meta.env.VITE_API_BASE || ''

/**
 * Error thrown for every failed call.
 * `status` is the HTTP status, or 0 when the Engine could not be reached at all;
 * `data` is the parsed response body (JSON object, text, or null);
 * `retryAfter` is the Retry-After header in whole seconds, or null.
 */
export class ApiError extends Error {
  constructor(message, { status, data = null, retryAfter = null, cause } = {}) {
    super(message, cause ? { cause } : undefined)
    this.name = 'ApiError'
    this.status = status
    this.data = data
    this.retryAfter = retryAfter
  }
}

export const TOKEN_KEY = 'token'
const EXPIRY_KEY = 'token_expires_at'

export function getToken() {
  return readStored(TOKEN_KEY)
}

/** When the stored token expires, in ms on this device's clock, or null if unknown. */
export function getTokenExpiry() {
  return Number(readStored(EXPIRY_KEY)) || null
}

export function storeToken(token, expiresInSeconds) {
  // Expiry first: other tabs react to the change of TOKEN_KEY and then read both.
  localStorage.setItem(EXPIRY_KEY, String(Date.now() + expiresInSeconds * 1000))
  localStorage.setItem(TOKEN_KEY, token)
}

export function clearToken() {
  localStorage.removeItem(EXPIRY_KEY)
  localStorage.removeItem(TOKEN_KEY)
}

const unauthorizedListeners = new Set()

/**
 * Run `listener` whenever the Engine answers 401 to the token that is stored right now.
 * Late answers to an older token are not reported. Returns the unsubscribe function.
 */
export function onUnauthorized(listener) {
  unauthorizedListeners.add(listener)
  return () => unauthorizedListeners.delete(listener)
}

function readRetryAfter(res) {
  const value = res.headers.get('retry-after')
  return value && /^\d+$/.test(value) ? Number(value) : null
}

function encodeBody(body) {
  if (body === undefined || body === null) return { body: undefined, contentType: null }
  // The browser sets multipart/form-data *with* its boundary; setting it here would break it.
  if (body instanceof FormData) return { body, contentType: null }
  return { body: JSON.stringify(body), contentType: 'application/json' }
}

async function readBody(res) {
  if (res.status === 204 || res.status === 205) return null
  const text = await res.text()
  if (!text) return null
  const type = res.headers.get('content-type') || ''
  if (type.includes('json')) {
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  return text
}

/**
 * Call the Engine: `api('/locations', { method: 'POST', body: {...} })`.
 *
 * - `body`: a plain object/array (sent as JSON) or a FormData instance (file uploads).
 * - Resolves with the parsed body, or null for empty responses (e.g. 204).
 * - Rejects with ApiError for non-2xx statuses (503 included) and network failures.
 * - `acceptStatuses`: extra statuses to resolve with instead of rejecting, for endpoints whose
 *   error payload is meaningful (the health check returns its report with 503).
 * - `auth: false`: do not send the stored token (login, registration).
 * - `expectedStatus`: require a specific success status for confirmed writes.
 * - `redirect`: pass 'error' for writes that must never be replayed at a redirected URL.
 */
export async function api(
  path,
  {
    method = 'GET',
    body,
    headers = {},
    signal,
    acceptStatuses = [],
    auth = true,
    expectedStatus,
    redirect,
  } = {},
) {
  const token = auth ? getToken() : null
  const encoded = encodeBody(body)

  let res
  try {
    res = await fetch(`${API_BASE}/api${path}`, {
      method,
      redirect,
      headers: {
        ...(encoded.contentType ? { 'Content-Type': encoded.contentType } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: encoded.body,
      signal,
    })
  } catch (cause) {
    if (cause?.name === 'AbortError') throw cause
    throw new ApiError('Network error: the Engine could not be reached', { status: 0, cause })
  }

  if (res.status === 401 && token && token === getToken()) {
    unauthorizedListeners.forEach((listener) => listener())
  }
  if (res.ok && expectedStatus !== undefined && res.status !== expectedStatus) {
    throw new ApiError('Unexpected success status', { status: res.status })
  }

  let data
  try {
    data = await readBody(res)
  } catch (cause) {
    throw new ApiError('Network error while reading the response', { status: res.status, cause })
  }

  if (!res.ok && !acceptStatuses.includes(res.status)) {
    const message =
      (data && typeof data === 'object' && data.error) || res.statusText || `HTTP ${res.status}`
    throw new ApiError(message, { status: res.status, data, retryAfter: readRetryAfter(res) })
  }
  return data
}

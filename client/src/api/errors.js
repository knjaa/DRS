// User-facing text for a failed api() call. 401 and 422 usually deserve page-specific handling
// first; everything else can be shown as is.
export function describeError(error) {
  const status = error?.status
  if (status === 0 || (status >= 200 && status < 300)) {
    return 'networkError'
  }
  if (status === 401) return 'invalidSession'
  if (status === 403) return 'forbidden'
  if (status === 502 || status === 503 || status === 504) {
    return 'unavailable'
  }
  return 'unexpected'
}

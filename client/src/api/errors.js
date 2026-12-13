// User-facing text for a failed api() call. 401 and 422 usually deserve page-specific handling
// first; everything else can be shown as is.
export function describeError(error) {
  const status = error?.status
  if (status === 0 || (status >= 200 && status < 300)) {
    return 'Could not reach the server. Check your connection and try again.'
  }
  if (status === 401) return 'Your session is no longer valid. Please sign in again.'
  if (status === 403) return 'You do not have permission to do this.'
  if (status === 502 || status === 503 || status === 504) {
    return 'The service is temporarily unavailable. Please try again in a moment.'
  }
  return 'Something went wrong. Please try again.'
}

import { useState, useEffect } from 'react'
import { useLanguage } from '../preferences.jsx'
import { readLocations } from '../api/locations.js'
import { PageState } from './Controls.jsx'

// Keyed by the requested path so previous results never render under a new URL.
export function LocationRead({ path, children }) {
  const { t } = useLanguage()

  const [attempt, retry] = useState(0)
  const [state, setState] = useState(null)
  useEffect(() => {
    const controller = new AbortController()
    readLocations(path, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ data })
      },
      (err) => {
        if (!controller.signal.aborted) setState({ status: err.status })
      },
    )
    return () => controller.abort()
  }, [path, attempt])
  if (!state) return <PageState kind="loading">{t('loadingLocation')}</PageState>
  if (state.data) return children(state.data)
  const message =
    state.status === 404 && path.startsWith('/')
      ? 'locationMissing'
      : [404, 405, 501].includes(state.status)
        ? 'locationsUnavailable'
        : state.status === 422
          ? 'checkSearch'
          : 'loadLocationFailed'
  return (
    <PageState
      kind="error"
      retry={() => {
        setState(null)
        retry(attempt + 1)
      }}
    >
      {t(message)}
    </PageState>
  )
}

import { useLanguage } from '../preferences.jsx'
import { useEffect, useRef, useState } from 'react'
import { rateLocation, readLocations } from '../api/locations.js'
import { useAuth } from '../auth/AuthContext.jsx'
import { Button } from './Controls.jsx'

function failure(status) {
  if (status === 403) return 'ratingDenied'
  if ([404, 405, 501].includes(status)) return 'ratingUnavailable'
  if ([400, 415, 422].includes(status)) return 'ratingRejected'
  return 'ratingUnconfirmed'
}

// The parent mounts a fresh form for each location, identity and session.
export function LocationRating({ item, onAverage }) {
  const { t } = useLanguage()

  const { isSessionCurrent, refreshUser } = useAuth()
  const [preview, setPreview] = useState(null)
  const [selected, setSelected] = useState(null)
  const [confirmed, setConfirmed] = useState(null)
  const [stale, setStale] = useState(false)
  const [phase, setPhase] = useState('idle')
  const [error, setError] = useState('')
  const active = useRef(null)
  useEffect(() => () => active.current?.abort(), [])
  const busy = phase === 'saving' || phase === 'refreshing'
  const disabled = busy || phase === 'blocked'

  async function submit(refreshOnly) {
    if (active.current || disabled || (!refreshOnly && (!selected || selected === confirmed)))
      return
    if (!isSessionCurrent()) {
      setPhase('blocked')
      setError('locationSession')
      return
    }
    const controller = new AbortController()
    active.current = controller
    const current = () => !controller.signal.aborted && isSessionCurrent()
    setError('')
    try {
      if (!refreshOnly) {
        setPhase('saving')
        const value = await rateLocation(item.id, selected, controller.signal)
        if (!current()) return
        setConfirmed(value)
      }
      setPhase('refreshing')
      try {
        const updated = await readLocations('/' + item.id, controller.signal)
        if (!current()) return
        if (updated.author_id !== item.author_id || updated.average_rating === null)
          throw new Error('Average unavailable')
        onAverage(updated.average_rating)
        setStale(false)
      } catch {
        if (current()) setStale(true)
      }
      if (current()) setPhase('idle')
    } catch (err) {
      if (!current()) return
      setPhase([400, 415, 422].includes(err.status) ? 'idle' : 'blocked')
      setError(failure(err.status))
      if (err.status === 403) void refreshUser()
    } finally {
      active.current = null
    }
  }

  return (
    <form
      className="location-rating"
      onSubmit={(event) => {
        event.preventDefault()
        submit(false)
      }}
    >
      <fieldset disabled={disabled}>
        <legend>{t('rate')}</legend>
        <div
          className="rating-options"
          onMouseLeave={() => setPreview(null)}
          onKeyDown={() => setPreview(null)}
        >
          {[1, 2, 3, 4, 5].map((value) => (
            <label
              key={value}
              onMouseEnter={() => {
                if (!disabled) setPreview(value)
              }}
            >
              <input
                type="radio"
                aria-label={String(value)}
                name="rating"
                value={value}
                checked={selected === value}
                onChange={() => {
                  setPreview(null)
                  setSelected(value)
                  setError('')
                }}
              />
              <span>
                <svg
                  aria-hidden="true"
                  width="36"
                  height="36"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeLinejoin="round"
                  strokeWidth="1.5"
                  fill={value <= (preview ?? selected) ? 'currentColor' : 'none'}
                >
                  <path d="m12 1.5 3.3 6.8 7.5 1-5.4 5.3 1.3 7.4-6.7-3.5L5.3 22l1.3-7.4-5.4-5.3 7.5-1Z" />
                </svg>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <Button type="submit" disabled={disabled || !selected || selected === confirmed}>
        {confirmed ? t('updateRating') : t('saveRating')}
      </Button>
      <div role="status" aria-live="polite" aria-atomic="true">
        {confirmed !== null && (
          <p>
            {t('lastRating')} {confirmed} / 5
          </p>
        )}
        {phase === 'saving' && <p>{t('savingRating')}</p>}
        {phase === 'refreshing' && <p>{t('refreshingAverage')}</p>}
      </div>
      {stale && !busy && (
        <div>
          <p role="alert">
            {selected === confirmed && t('ratingSaved') + ' '}
            {t('staleAverage')}
          </p>
          <Button variant="quiet" disabled={disabled} onClick={() => submit(true)}>
            {t('refreshAverage')}
          </Button>
        </div>
      )}
      {error && (
        <p className="message message-error" role="alert">
          {t(error)}
        </p>
      )}
    </form>
  )
}

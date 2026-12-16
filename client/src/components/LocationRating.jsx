import { useEffect, useRef, useState } from 'react'
import { rateLocation, readLocations } from '../api/locations.js'
import { useAuth } from '../auth/AuthContext.jsx'
import { Button } from './Controls.jsx'

function failure(status) {
  if (status === 403) return 'You do not have permission to rate this location.'
  if ([404, 405, 501].includes(status))
    return 'Rating is unavailable for this location on this server.'
  if ([400, 415, 422].includes(status))
    return 'The server rejected this rating. Choose a value from 1 to 5.'
  return 'Rating not confirmed. Reload the location before submitting again.'
}

// The parent mounts a fresh form for each location, identity and session.
export function LocationRating({ item, onAverage }) {
  const { isSessionCurrent, refreshUser } = useAuth()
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
      setError('Session changed. Reload the location.')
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
        <legend>Rate this location</legend>
        <div className="rating-options">
          {[1, 2, 3, 4, 5].map((value) => (
            <label key={value}>
              <input
                type="radio"
                name="rating"
                value={value}
                checked={selected === value}
                onChange={() => {
                  setSelected(value)
                  setError('')
                }}
              />
              <span>{value}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <Button type="submit" disabled={disabled || !selected || selected === confirmed}>
        {confirmed ? 'Update rating' : 'Save rating'}
      </Button>
      <div role="status" aria-live="polite" aria-atomic="true">
        {confirmed !== null && <p>Last confirmed rating: {confirmed} / 5</p>}
        {phase === 'saving' && <p>Saving rating…</p>}
        {phase === 'refreshing' && <p>Refreshing average…</p>}
      </div>
      {stale && !busy && (
        <div>
          <p role="alert">
            {selected === confirmed && 'Rating saved. '}The displayed average may be out of date.
          </p>
          <Button variant="quiet" disabled={disabled} onClick={() => submit(true)}>
            Refresh average
          </Button>
        </div>
      )}
      {error && (
        <p className="message message-error" role="alert">
          {error}
        </p>
      )}
    </form>
  )
}

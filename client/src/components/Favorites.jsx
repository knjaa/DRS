import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../auth/AuthContext.jsx'
import { changeFavorite, findFavorite, listFavorites, readLocations } from '../api/locations.js'
import { Button, PageState } from './Controls.jsx'
import { pageSize } from '../api/adminValidation.js'

function failure(status, writing) {
  if (status === 403) return 'You do not have permission to manage favorites.'
  if ([404, 405, 501].includes(status))
    return 'Favorites are unavailable for this location or server.'
  return writing
    ? 'Favorite change not confirmed. Check your favorites before trying again.'
    : 'Could not check favorites.'
}

async function refreshCount(id, member, signal, live, onCount, setStaleCount) {
  try {
    const item = await readLocations('/' + id, signal)
    if (!live()) return
    if (member && item.favorite_count === 0) throw new Error('Inconsistent favorite count')
    onCount(item.favorite_count)
    setStaleCount(false)
  } catch {
    // A failed public read does not invalidate confirmed personal membership.
    if (live()) setStaleCount(true)
  }
}

// The route keys isolate both the collection and the detail control by session.
function useFavorites({ page, id, onCount }) {
  const { isSessionCurrent, refreshUser } = useAuth()
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [saving, setSaving] = useState(false)
  const [staleCount, setStaleCount] = useState(false)
  const write = useRef(null)
  useEffect(() => {
    const controller = new AbortController()
    const live = () => !controller.signal.aborted && isSessionCurrent()
    async function load() {
      if (!live()) return
      try {
        if (id) {
          const found = await findFavorite(id, controller.signal, isSessionCurrent)
          if (!live()) return
          if (found) {
            onCount(found.favorite_count)
            setStaleCount(false)
          } else if (attempt > 0) {
            await refreshCount(id, false, controller.signal, live, onCount, setStaleCount)
            if (!live()) return
          }
          setResult({ member: !!found })
        } else {
          const data = await listFavorites(page, controller.signal)
          if (live()) setResult(data)
        }
      } catch (err) {
        if (!live()) return
        setError(failure(err.status, false))
        if (err.status === 403) void refreshUser()
      }
    }
    load()
    return () => {
      controller.abort()
      write.current?.abort()
    }
  }, [attempt, id, page, isSessionCurrent, refreshUser, onCount])

  function reload() {
    if (write.current) return
    setNotice('')
    setError('')
    setResult(null)
    setAttempt((n) => n + 1)
  }

  async function change(target) {
    if (write.current || !result || error) return
    if (!isSessionCurrent()) {
      setError('Session changed. Reload the page.')
      return
    }
    const controller = new AbortController()
    const live = () => !controller.signal.aborted && isSessionCurrent()
    write.current = controller
    setSaving(true)
    setNotice('')
    const add = id ? !result.member : false
    try {
      await changeFavorite(target, add, controller.signal)
      if (!live()) return
      setNotice(add ? 'Added to favorites.' : 'Removed from favorites.')
      if (id) {
        setResult({ member: add })
        await refreshCount(id, add, controller.signal, live, onCount, setStaleCount)
      } else {
        setResult(null)
        setAttempt((n) => n + 1)
      }
    } catch (err) {
      if (!live()) return
      setError(failure(err.status, true))
      if (err.status === 403) void refreshUser()
    } finally {
      write.current = null
      if (live()) setSaving(false)
    }
  }
  return { result, error, notice, saving, change, reload, staleCount }
}

export function FavoriteControl({ id, onCount }) {
  const { result, error, notice, saving, change, reload, staleCount } = useFavorites({
    id,
    onCount,
  })
  return (
    <div className="favorite-control">
      {result && !error && (
        <Button variant="quiet" disabled={saving} onClick={() => change(id)}>
          {result.member ? 'Remove from favorites' : 'Add to favorites'}
        </Button>
      )}
      <span role="status" aria-live="polite">
        {error ||
          (saving
            ? 'Updating favorites…'
            : !result
              ? 'Checking favorites…'
              : notice || (result.member ? 'In your favorites' : 'Not in your favorites'))}
        {!saving && staleCount && ' Favorite count may be out of date.'}
      </span>
      {(error || (staleCount && !saving && result)) && (
        <Button variant="quiet" onClick={reload}>
          Check favorites
        </Button>
      )}
    </div>
  )
}

export function FavoriteList({ page, changePage, children }) {
  const { result, error, notice, saving, change, reload } = useFavorites({ page })
  const last = result ? Math.max(1, Math.ceil(result.total / pageSize)) : null
  useEffect(() => {
    if (last && page > last) changePage(last, true)
  }, [last, page, changePage])
  return (
    <>
      {notice && (
        <p className="message message-success" role="status">
          {notice}
        </p>
      )}
      {error && (
        <PageState kind="error" retry={reload}>
          {error}
        </PageState>
      )}
      {saving && <PageState kind="loading">Removing favorite…</PageState>}
      {!error && (!result || page > last) && (
        <PageState kind="loading">Loading favorites…</PageState>
      )}
      {result &&
        page <= last &&
        (result.items.length ? (
          children(result, change, saving || !!error)
        ) : (
          <PageState kind="empty">You have no favorite locations yet.</PageState>
        ))}
    </>
  )
}

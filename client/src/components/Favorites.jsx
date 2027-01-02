import { useLanguage } from '../preferences.jsx'
import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../auth/AuthContext.jsx'
import { changeFavorite, findFavorite, listFavorites, readLocations } from '../api/locations.js'
import { Button, PageState } from './Controls.jsx'
import { pageSize } from '../api/adminValidation.js'

function failure(status, writing) {
  if (status === 403) return 'favoritesDenied'
  if ([404, 405, 501].includes(status)) return 'favoritesUnavailable'
  return writing ? 'favoriteUnconfirmed' : 'favoriteCheckFailed'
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
export function useFavorites({ page, id, onCount, loadPage }) {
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
          const found = await findFavorite(id, controller.signal, isSessionCurrent, loadPage)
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
  }, [attempt, id, page, isSessionCurrent, refreshUser, onCount, loadPage])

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
      setError('sessionChanged')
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
      setNotice(add ? 'added' : 'removed')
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
  const { t } = useLanguage()

  const { result, error, notice, saving, change, reload, staleCount } = useFavorites({
    id,
    onCount,
  })
  return (
    <div className="favorite-control">
      {result && !error && (
        <Button
          variant="quiet"
          aria-label={result.member ? t('removeFavorite') : t('addFavorite')}
          title={result.member ? t('removeFavorite') : t('addFavorite')}
          data-saved={result.member}
          disabled={saving}
          onClick={() => change(id)}
        >
          <svg
            aria-hidden="true"
            width="21"
            height="21"
            viewBox="0 0 24 24"
            fill={result.member ? 'currentColor' : 'none'}
            stroke="currentColor"
            strokeWidth="2"
          >
            <path d="M12 21 3 12C-2 5 7 0 12 6c5-6 14-1 9 6Z" />
          </svg>
          {result.member ? t('savedSpot') : t('saveSpot')}
        </Button>
      )}
      <span
        className={result && !error && !saving && !staleCount ? 'header-label' : undefined}
        role="status"
        aria-live="polite"
      >
        {t(error) ||
          (saving
            ? t('savingFavorites')
            : !result
              ? t('checkingFavorites')
              : t(notice) || (result.member ? t('inFavorites') : t('notInFavorites')))}
        {!saving && staleCount && ' ' + t('staleCount')}
      </span>
      {(error || (staleCount && !saving && result)) && (
        <Button variant="quiet" onClick={reload}>
          {t('checkFavorites')}
        </Button>
      )}
    </div>
  )
}

export function FavoriteList({ page, changePage, children }) {
  const { t } = useLanguage()

  const { result, error, notice, saving, change, reload } = useFavorites({ page })
  const last = result ? Math.max(1, Math.ceil(result.total / pageSize)) : null
  useEffect(() => {
    if (last && page > last) changePage(last, true)
  }, [last, page, changePage])
  return (
    <>
      {notice && (
        <p className="message message-success" role="status">
          {t(notice)}
        </p>
      )}
      {error && (
        <PageState kind="error" retry={reload}>
          {t(error)}
        </PageState>
      )}
      {saving && <PageState kind="loading">{t('removingFavorite')}</PageState>}
      {!error && (!result || page > last) && (
        <PageState kind="loading">{t('loadingFavorites')}</PageState>
      )}
      {result &&
        page <= last &&
        (result.items.length ? (
          children(result, change, saving || !!error)
        ) : (
          <PageState kind="empty">{t('noFavorites')}</PageState>
        ))}
    </>
  )
}

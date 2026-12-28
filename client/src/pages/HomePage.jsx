import { LocationRead } from '../components/LocationRead.jsx'
import { LocationCard } from '../components/LocationCard.jsx'
import { PageState } from '../components/Controls.jsx'
import { useAuth } from '../auth/AuthContext.jsx'
import { listFavorites } from '../api/locations.js'
import { useCallback, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { limits } from '../api/locations.js'
import { useLanguage } from '../preferences.jsx'

export function HomePage() {
  const { t } = useLanguage()
  const navigate = useNavigate()
  const [invalid, setInvalid] = useState(false)
  function submit(event) {
    event.preventDefault()
    const field = event.currentTarget.elements.namedItem('q')
    const q = field.value.trim()
    if ([...q].length > limits.q) {
      setInvalid(true)
      field.focus()
      return
    }
    navigate(q ? '/locations?' + new URLSearchParams({ q }) : '/locations')
  }
  return (
    <>
      <section className="hero">
        <h1>{t('headline')}</h1>
        <form role="search" onSubmit={submit}>
          <div className="hero-search">
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              width="28"
              height="28"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
            >
              <path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0Z" />
              <circle cx="12" cy="10" r="2.5" />
            </svg>
            <input
              type="search"
              name="q"
              aria-label={t('locationName')}
              placeholder={t('heroSearch')}
              aria-invalid={invalid}
              aria-describedby={invalid ? 'hero-error' : undefined}
              onChange={() => setInvalid(false)}
            />
            <button type="submit" aria-label={t('search')}>
              <svg
                aria-hidden="true"
                viewBox="0 0 24 24"
                width="26"
                height="26"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
              >
                <circle cx="10" cy="10" r="8" />
                <path d="m16 16 6 6" />
              </svg>
              <span>{t('search')}</span>
            </button>
          </div>
          {invalid && (
            <p id="hero-error" role="alert">
              {t('searchLimit', { field: t('locationName'), max: limits.q })}
            </p>
          )}
        </form>
      </section>
      <PopularLocations />
    </>
  )
}

function PopularLocations() {
  const { t } = useLanguage()
  const { user, generation } = useAuth()
  return (
    <section className="popular" aria-labelledby="popular-title">
      <div className="popular-heading">
        <h2 id="popular-title">{t('popularTitle')}</h2>
        <Link to="/locations?sort=popular">
          {t('viewAll')}{' '}
          <svg
            aria-hidden="true"
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
          >
            <path d="M2 12h19m-8-8 8 8-8 8" />
          </svg>
        </Link>
      </div>
      <LocationRead path="?page=1&page_size=3&sort=popular">
        {({ items }) =>
          items.length ? (
            <PopularGrid key={[generation, user?.id, user?.role].join(':')} items={items} />
          ) : (
            <PageState kind="empty">{t('noLocations')}</PageState>
          )
        }
      </LocationRead>
    </section>
  )
}

function PopularGrid({ items }) {
  // Cards mount and unmount together. Share only concurrent reads, never cache membership after a write.
  const requests = useRef(new Map())
  const loadPage = useCallback((page, signal, size) => {
    const pending = requests.current
    const request = pending.get(page)
    if (request && !request.signal.aborted) return request.promise
    const promise = listFavorites(page, signal, size).finally(() => {
      if (pending.get(page)?.promise === promise) pending.delete(page)
    })
    pending.set(page, { promise, signal })
    return promise
  }, [])
  return (
    <div className="popular-grid">
      {items.map((item) => (
        <LocationCard search="?sort=popular" key={item.id} item={item} loadPage={loadPage} />
      ))}
    </div>
  )
}

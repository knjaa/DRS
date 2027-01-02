import { LocationCard } from '../components/LocationCard.jsx'
import { LocationRead } from '../components/LocationRead.jsx'
import { useLanguage } from '../preferences.jsx'
import { useLayoutEffect, useCallback, useEffect, useRef, useState } from 'react'
import { Link, useLocation, useParams, useSearchParams } from 'react-router'
import {
  listFavorites,
  difficulties,
  limits,
  locationId,
  locationQuery,
  sorts,
} from '../api/locations.js'
import { avatarSource as imageSource } from '../api/profile.js'
import { Badge, Button, PageState, Pagination } from '../components/Controls.jsx'
import { Field } from '../components/Field.jsx'
import { ROLES, useAuth } from '../auth/AuthContext.jsx'
import { LocationManager } from './LocationManager.jsx'
import { LocationRating } from '../components/LocationRating.jsx'
import { FavoriteControl, FavoriteList } from '../components/Favorites.jsx'
import { LocationComments } from '../components/LocationComments.jsx'

function Photo({ item }) {
  const { t } = useLanguage()

  const [broken, setBroken] = useState(false)
  const src = imageSource(item.image_url)
  return src && !broken ? (
    <img
      className="spot-photo"
      src={src}
      loading="lazy"
      alt={item.name}
      onError={() => setBroken(true)}
    />
  ) : (
    <div className="spot-photo spot-placeholder">{t('noPhoto')}</div>
  )
}

function Summary({ item, average = item.average_rating, count = item.favorite_count }) {
  const { t, count: quantity, number } = useLanguage()

  return (
    <div className="spot-summary">
      <Badge>{item.water_type}</Badge>
      <Badge>{t(item.difficulty)}</Badge>
      <span>
        {t('average')} <strong>{average === null ? t('unrated') : number(average) + ' / 5'}</strong>
      </span>
      <span>{quantity('favorite', count)}</span>
    </div>
  )
}

const icons = {
  waterType: 'M12 2C10 6 5 11 5 15a7 7 0 0 0 14 0c0-4-5-9-7-13Z',
  difficulty: 'M1 19 7 9l3 3 5-8 8 15H1ZM12 9l3 2 3-2M9 11l3 4',
  season: 'M10 22v-8C9 5 14 3 22 2c0 9-3 13-12 12ZM10 16C4 16 2 13 2 7c6 1 8 3 8 9Zm0-2 6-6',
  daytime: 'M1 18h22M6 15a6 6 0 0 1 12 0M12 2v3M3 6l2 2m14 0 2-2M1 13l2 1m18 0 2-1',
  duration: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 5v7l4 2',
  anglers:
    'M12 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM1 20a7 7 0 0 1 14 0ZM15 5a4 4 0 1 1 0 6m1 2q6 0 7 7h-5',
}

function QuickFacts({ item }) {
  const { t, number } = useLanguage()
  const facts = {
    waterType: item.water_type,
    difficulty: t(item.difficulty),
    season: item.season,
    daytime: item.time_of_day,
    duration: item.trip_duration,
    anglers: item.recommended_anglers == null ? null : number(item.recommended_anglers),
  }
  return (
    <dl className="quick-facts">
      {Object.entries(facts).map(([key, value]) => (
        <div key={key}>
          <dt>
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              width="36"
              height="36"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.45"
              strokeLinejoin="round"
              strokeLinecap="round"
            >
              <path d={icons[key]} />
            </svg>
            {t(key)}
          </dt>
          <dd>{value ?? t('unspecified')}</dd>
        </div>
      ))}
    </dl>
  )
}

function GuideBadges({ values }) {
  const { t } = useLanguage()
  return values.length ? (
    <ul className="guide-badges">
      {values.map((value, i) => (
        <li key={i}>{value}</li>
      ))}
    </ul>
  ) : (
    <p>{t('none')}</p>
  )
}

function LocationMap({ latitude, longitude }) {
  const { t, number } = useLanguage()
  const osm = 'https://www.openstreetmap.org'
  // Standard OSM tiles use Web Mercator, which cannot display the poles.
  const limit = 85.05112878
  const bounds = [
    longitude - 0.035,
    Math.max(-limit, latitude - 0.014),
    longitude + 0.035,
    Math.min(limit, latitude + 0.014),
  ]
  const embed = new URLSearchParams({
    bbox: bounds.join(','),
    layer: 'mapnik',
    marker: [latitude, longitude].join(','),
  })
  const link = new URLSearchParams({ mlat: latitude, mlon: longitude })
  return (
    <>
      {Math.abs(latitude) <= limit && (
        <iframe
          className="location-map"
          title={t('mapTitle')}
          loading="lazy"
          sandbox="allow-scripts allow-same-origin allow-popups"
          referrerPolicy="strict-origin"
          src={osm + '/export/embed.html?' + embed}
        />
      )}
      <div className="map-links">
        <a href={osm + '/copyright'} target="_blank" rel="noopener noreferrer">
          {t('mapCredit')}
        </a>
        <a
          href={osm + '/?' + link + '#map=14/' + latitude + '/' + longitude}
          target="_blank"
          rel="noopener noreferrer"
        >
          {t('openMap')}
        </a>
      </div>
      <div className="map-coordinates">
        <span>
          <span className="header-label">{t('latitude')}</span>
          <b>{number(Math.abs(latitude))}</b>° {latitude < 0 ? 'S' : 'N'}
        </span>
        <span>
          <span className="header-label">{t('longitude')}</span>
          <b>{number(Math.abs(longitude))}</b>° {longitude < 0 ? 'W' : 'E'}
        </span>
      </div>
    </>
  )
}

function Details({ item, actions }) {
  const { t, number, dateTime, count: quantity } = useLanguage()

  const heading = useRef(null)
  const [average, setAverage] = useState(item.average_rating)
  const [count, setCount] = useState(item.favorite_count)
  const { user } = useAuth()
  const canFavorite = user?.role === ROLES.READER || user?.role === ROLES.AUTHOR
  const canRate = canFavorite && user.id !== item.author_id
  useEffect(() => {
    heading.current.focus({ preventScroll: true })
    heading.current.closest('article').scrollIntoView?.()
  }, [])
  return (
    <article className="spot-detail">
      <div className="location-panorama">
        <Photo key={item.image_url} item={item} />
        <div className="location-title">
          <h1 ref={heading} tabIndex={-1}>
            {item.name}
          </h1>
          <div className="location-score">
            <svg aria-hidden="true" width="26" height="26" viewBox="0 0 24 24" fill="#ffd04b">
              <path d="m12 1 3.4 7 7.6 1-5.5 5.5 1.3 7.5-6.8-3.6L5.2 22l1.3-7.5L1 9l7.6-1Z" />
            </svg>
            <span className="header-label">{t('average')}</span>
            <strong>{average === null ? t('unrated') : number(average) + ' / 5'}</strong>
            <span>
              <svg
                aria-hidden="true"
                width="23"
                height="23"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
              >
                <path d="M12 21 3 12C-2 5 7 0 12 6c5-6 14-1 9 6Z" />
              </svg>
              {quantity('favorite', count)}
            </span>
          </div>
        </div>
        {canFavorite && <FavoriteControl id={item.id} onCount={setCount} />}
      </div>
      <div className="detail-body">
        <QuickFacts item={item} />
        <div className="guide-columns">
          <section className="fishing-guide">
            <h2>{t('fishingGuide')}</h2>
            <h3>{t('targetFish')}</h3>
            <GuideBadges values={item.target_fish} />
            <h3>{t('equipment')}</h3>
            <p>{item.equipment ?? t('unspecified')}</p>
            <h3>{t('technique')}</h3>
            <p>{item.technique_steps ?? t('unspecified')}</p>
            <h3>{t('tags')}</h3>
            <GuideBadges values={item.tags} />
          </section>
          <aside className="location-info">
            <h2>{t('location')}</h2>
            <LocationMap latitude={item.latitude} longitude={item.longitude} />
            <dl className="facts">
              <dt>{t('published')}</dt>
              <dd>
                <time dateTime={item.created_at}>{dateTime(item.created_at)}</time>
              </dd>
              <dt>{t('updated')}</dt>
              <dd>
                {item.updated_at ? (
                  <time dateTime={item.updated_at}>{dateTime(item.updated_at)}</time>
                ) : (
                  t('noUpdates')
                )}
              </dd>
            </dl>
            {actions}
          </aside>
        </div>
        <div className="location-interactions">
          {canRate && <LocationRating item={item} onAverage={setAverage} />}
          <LocationComments locationId={item.id} />
        </div>
      </div>
    </article>
  )
}

function ListingCards({ items, query }) {
  const pending = useRef(new Map())
  const loadPage = useCallback((page, signal, size) => {
    const request = pending.current.get(page)
    if (request && !request.signal.aborted) return request.promise
    const promise = listFavorites(page, signal, size).finally(() => {
      if (pending.current.get(page)?.promise === promise) pending.current.delete(page)
    })
    pending.current.set(page, { promise, signal })
    return promise
  }, [])
  return (
    <>
      <datalist id="water-types">
        {[...new Set(items.map((row) => row.water_type))].map((value) => (
          <option key={value} value={value} />
        ))}
      </datalist>
      <datalist id="fish-species">
        {[...new Set(items.flatMap((row) => row.target_fish))].map((value) => (
          <option key={value} value={value} />
        ))}
      </datalist>
      <div className="popular-grid">
        {items.map((item) => (
          <LocationCard
            key={item.id}
            item={item}
            search={'?' + query}
            imageAlt={item.name}
            loadPage={loadPage}
          />
        ))}
      </div>
    </>
  )
}

function ListingPages({ data, changePage }) {
  const { t, number } = useLanguage()
  const { page, page_size, total } = data
  const last = Math.ceil(total / page_size)
  if (last < 2) return null
  const start = Math.max(1, Math.min(page - 2, last - 4))
  return (
    <nav className="listing-pages" aria-label={t('pagination')}>
      <span className="header-label" role="status">
        {t('page')} {number(page)} {t('of')} {number(last)}
      </span>
      <button type="button" disabled={page === 1} onClick={() => changePage(page - 1)}>
        <span className="header-label">{t('previous')}</span>
        <span aria-hidden="true">‹</span>
      </button>
      {Array.from({ length: Math.min(5, last) }, (_, index) => start + index).map((n) => (
        <button
          key={n}
          type="button"
          aria-label={t('page') + ' ' + number(n)}
          aria-current={page === n ? 'page' : undefined}
          onClick={() => {
            if (n !== page) changePage(n)
          }}
        >
          {number(n)}
        </button>
      ))}
      <button type="button" disabled={page === last} onClick={() => changePage(page + 1)}>
        <span className="header-label">{t('next')}</span>
        <span aria-hidden="true">›</span>
      </button>
    </nav>
  )
}

function Results({ data, query, changePage, region, remove, busy }) {
  const { t, count: quantity } = useLanguage()

  const { generation, user } = useAuth()
  const count = useRef(null)
  useEffect(() => {
    if (document.activeElement === region.current) count.current?.focus()
  }, [region])
  if (!data.items.length)
    return (
      <PageState kind="empty">
        {data.total ? t('emptyPage') : t('noLocations')}
        {data.total > 0 && <Button onClick={() => changePage(1)}>{t('firstPage')}</Button>}
      </PageState>
    )
  return (
    <>
      <p role="status" ref={count} tabIndex={-1}>
        {quantity('location', data.total)}
      </p>
      {!remove ? (
        <>
          <ListingCards
            key={[generation, user?.id, user?.role].join(':')}
            items={data.items}
            query={query}
          />
          <ListingPages data={data} changePage={changePage} />
        </>
      ) : (
        <>
          <div className="spot-grid">
            {data.items.map((item) => (
              <article key={item.id} className="card spot-card">
                <Photo item={item} />
                <div>
                  <h2>
                    <Link
                      to={'/locations/' + item.id + (remove ? '' : '?' + query)}
                      state={remove ? { favoritesPage: data.page } : null}
                    >
                      {item.name}
                    </Link>
                  </h2>
                  <p>{item.target_fish.join(', ')}</p>
                  <Summary item={item} />
                  {remove && (
                    <Button
                      variant="quiet"
                      disabled={busy}
                      aria-label={t('remove') + ' ' + item.name + ' ' + t('fromFavorites')}
                      onClick={() => remove(item.id)}
                    >
                      {t('removeFavorite')}
                    </Button>
                  )}
                </div>
              </article>
            ))}
          </div>
          <Pagination
            page={data.page}
            pageSize={data.page_size}
            total={data.total}
            busy={busy}
            onPageChange={changePage}
          />
        </>
      )}
    </>
  )
}

export function LocationPage() {
  const { t } = useLanguage()

  const { user, generation, status } = useAuth()
  const from = locationId(useLocation().state?.favoritesPage)
  const id = locationId(useParams().locationId)
  const [params] = useSearchParams()
  return (
    <>
      {from && (user?.role === ROLES.READER || user?.role === ROLES.AUTHOR) ? (
        <Link className="detail-back" to={'/favorites?page=' + from}>
          {t('backFavorites')}
        </Link>
      ) : (
        <Link className="detail-back" to={'/locations?' + locationQuery(params)}>
          {t('backLocations')}
        </Link>
      )}
      {id && status === 'loading' ? (
        <PageState kind="loading">{t('loadingLocation')}</PageState>
      ) : id ? (
        <LocationRead path={'/' + id} key={[id, generation, user?.id, user?.role].join(':')}>
          {(item) =>
            user?.role === ROLES.AUTHOR && item.author_id === user.id ? (
              <LocationManager initial={item}>
                {(current, actions) => <Details item={current} actions={actions} />}
              </LocationManager>
            ) : (
              <Details item={item} />
            )
          }
        </LocationRead>
      ) : (
        <PageState kind="error">{t('invalidLocation')}</PageState>
      )}
    </>
  )
}

export function FavoritesPage() {
  const { t } = useLanguage()

  const { user, generation } = useAuth()
  const [params, setParams] = useSearchParams()
  const page = locationId(params.get('page')) || 1
  const region = useRef(null)
  function changePage(next, replace = false) {
    region.current.focus()
    setParams({ page: String(next) }, { replace })
  }
  return (
    <section ref={region} tabIndex={-1} aria-label={t('favoriteLocations')}>
      <h1>{t('myFavorites')}</h1>
      <FavoriteList
        key={[generation, user.id, user.role, page].join(':')}
        page={page}
        changePage={changePage}
      >
        {(data, remove, busy) => (
          <Results
            data={data}
            changePage={changePage}
            region={region}
            remove={remove}
            busy={busy}
          />
        )}
      </FavoriteList>
    </section>
  )
}

function Search({ query, apply }) {
  const { t, option } = useLanguage()

  const [error, setError] = useState(null)
  const filtered = ['water_type', 'species', 'difficulty'].some((key) => query.has(key))
  const active = filtered || query.has('q')
  const [draft, setDraft] = useState(false)
  const [expanded, setExpanded] = useState(filtered)
  useLayoutEffect(() => {
    error?.field.focus()
  }, [error])
  const fieldError = (name) =>
    error?.name === name ? (
      <span role="alert">
        {t('searchLimit', {
          field: t({ q: 'locationName', water_type: 'waterType', species: 'fishSpecies' }[name]),
          max: error.max,
        })}
      </span>
    ) : null
  function submit(event) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    for (const [name, max] of Object.entries(limits)) {
      if ([...form.get(name).trim()].length > max) {
        const field = event.currentTarget.elements.namedItem(name)
        setError({ field, name, max })
        if (name !== 'q') setExpanded(true)

        return
      }
    }
    form.set('page_size', query.get('page_size'))
    setError(null)
    apply(locationQuery(form))
  }
  return (
    <form
      role="search"
      aria-label={t('fishingLocations')}
      className="spot-search"
      onSubmit={submit}
      onChange={(event) => {
        const form = new FormData(event.currentTarget)
        setDraft(['q', 'water_type', 'species', 'difficulty'].some((key) => form.get(key).trim()))
      }}
    >
      <div className="listing-fields">
        <div className="name-search">
          <svg
            width="22"
            height="22"
            aria-hidden="true"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          >
            <circle cx="10" cy="10" r="8" />
            <path d="m16 16 6 6" />
          </svg>
          <Field
            required={false}
            type="search"
            name="q"
            error={fieldError('q')}
            label={t('locationName')}
            defaultValue={query.get('q') || ''}
            placeholder={t('searchName')}
          />
        </div>
        <button
          type="button"
          className="button button-quiet filter-toggle"
          aria-expanded={expanded}
          aria-controls="more-filters"
          onClick={() => setExpanded(!expanded)}
        >
          {t('filters')}
        </button>
        <div id="more-filters">
          <Field
            required={false}
            name="water_type"
            list="water-types"
            error={fieldError('water_type')}
            label={t('waterType')}
            defaultValue={query.get('water_type') || ''}
            placeholder={t('waterType')}
            title={t('exactType')}
          />
          <Field
            required={false}
            name="species"
            list="fish-species"
            error={fieldError('species')}
            label={t('fishSpecies')}
            defaultValue={query.get('species') || ''}
            placeholder={t('fishSpecies')}
            title={t('exactSpecies')}
          />
          <Field
            required={false}
            name="difficulty"
            label={t('difficulty')}
            defaultValue={query.get('difficulty') || ''}
          >
            <option value="">{t('difficulty')}</option>
            {difficulties.map((level) => (
              <option key={level} value={level}>
                {option(level)}
              </option>
            ))}
          </Field>
        </div>
        <Button type="submit">{t('search')}</Button>
      </div>
      {(active || draft) && (
        <button
          type="button"
          className="listing-reset"
          onClick={(event) => {
            const form = event.currentTarget.form
            form.reset()
            setError(null)
            setDraft(false)
            if (active) apply({})
            else form.elements.namedItem('q').focus()
          }}
        >
          {t('reset')}
        </button>
      )}
      <div className="listing-sort">
        <label htmlFor="list-sort">{t('sortBy')}</label>
        <select
          id="list-sort"
          name="sort"
          defaultValue={query.get('sort')}
          onChange={(e) => e.target.form.requestSubmit()}
        >
          {Object.entries(sorts).map(([value, label]) => (
            <option key={value} value={value}>
              {t(label)}
            </option>
          ))}
        </select>
      </div>
    </form>
  )
}

export function LocationsPage() {
  const { t } = useLanguage()

  const { user } = useAuth()
  const region = useRef(null)
  const [params, setParams] = useSearchParams()
  const query = locationQuery(params)
  function apply(next) {
    region.current.focus()
    setParams(next)
  }
  function changePage(page) {
    const next = new URLSearchParams(query)
    next.set('page', page)
    apply(next)
  }
  return (
    <section className="location-listing">
      <div className="listing-heading">
        <h1>{t('fishingLocations')}</h1>
        {user?.role === ROLES.AUTHOR && (
          <Link className="button" to="/locations/new">
            {t('addLocation')}
          </Link>
        )}
      </div>
      <Search key={'filters:' + params} query={query} apply={apply} />
      <section ref={region} tabIndex={-1} aria-label={t('results')}>
        <LocationRead path={'?' + query} key={'results:' + query}>
          {(data) => <Results data={data} query={query} changePage={changePage} region={region} />}
        </LocationRead>
      </section>
    </section>
  )
}

import { useLanguage } from '../preferences.jsx'
import { useEffect, useRef, useState } from 'react'
import { Link, useLocation, useParams, useSearchParams } from 'react-router'
import {
  difficulties,
  limits,
  locationId,
  locationQuery,
  readLocations,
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

function Details({ item, actions }) {
  const { t, number, dateTime } = useLanguage()

  const heading = useRef(null)
  const [average, setAverage] = useState(item.average_rating)
  const [count, setCount] = useState(item.favorite_count)
  const { user } = useAuth()
  const canFavorite = user?.role === ROLES.READER || user?.role === ROLES.AUTHOR
  const canRate = canFavorite && user.id !== item.author_id
  useEffect(() => {
    heading.current.focus()
  }, [])
  return (
    <article className="card spot-detail">
      <h1 ref={heading} tabIndex={-1}>
        {item.name}
      </h1>
      <Summary item={item} average={average} count={count} />
      {canFavorite && <FavoriteControl id={item.id} onCount={setCount} />}
      {canRate && <LocationRating item={item} onAverage={setAverage} />}
      {actions}
      <Photo key={item.image_url} item={item} />
      <dl className="facts">
        <dt>{t('locationId')}</dt>
        <dd>#{item.id}</dd>
        <dt>{t('authorLabel')}</dt>
        <dd>
          {t('userNumber')}
          {item.author_id}
        </dd>
        <dt>{t('latitude')}</dt>
        <dd>{number(item.latitude)}</dd>
        <dt>{t('longitude')}</dt>
        <dd>{number(item.longitude)}</dd>
        <dt>{t('targetFish')}</dt>
        <dd>{item.target_fish.join(', ')}</dd>
        <dt>{t('season')}</dt>
        <dd>{item.season ?? t('unspecified')}</dd>
        <dt>{t('daytime')}</dt>
        <dd>{item.time_of_day ?? t('unspecified')}</dd>
        <dt>{t('duration')}</dt>
        <dd>{item.trip_duration ?? t('unspecified')}</dd>
        <dt>{t('anglers')}</dt>
        <dd>{item.recommended_anglers ? number(item.recommended_anglers) : t('unspecified')}</dd>
        <dt>{t('equipment')}</dt>
        <dd>{item.equipment ?? t('unspecified')}</dd>
        <dt>{t('technique')}</dt>
        <dd>{item.technique_steps ?? t('unspecified')}</dd>
        <dt>{t('tags')}</dt>
        <dd>{item.tags.join(', ') || t('none')}</dd>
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
      <LocationComments locationId={item.id} />
    </article>
  )
}

function Results({ data, query, changePage, region, remove, busy }) {
  const { t, count: quantity } = useLanguage()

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
  )
}

// Keyed by the requested path so previous results never render under a new URL.
function LocationRead({ path, children }) {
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

export function LocationPage() {
  const { t } = useLanguage()

  const { user, generation } = useAuth()
  const from = locationId(useLocation().state?.favoritesPage)
  const id = locationId(useParams().locationId)
  const [params] = useSearchParams()
  return (
    <>
      {from && (user?.role === ROLES.READER || user?.role === ROLES.AUTHOR) ? (
        <Link to={'/favorites?page=' + from}>{t('backFavorites')}</Link>
      ) : (
        <Link to={'/locations?' + locationQuery(params)}>{t('backLocations')}</Link>
      )}
      {id ? (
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
        setError({
          name,
          max,
        })
        field.focus()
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
      className="card spot-search"
      onSubmit={submit}
    >
      <Field
        required={false}
        type="search"
        name="q"
        error={fieldError('q')}
        label={t('locationName')}
        defaultValue={query.get('q') || ''}
        placeholder={t('searchName')}
      />
      <Field
        required={false}
        name="water_type"
        error={fieldError('water_type')}
        label={t('waterType')}
        defaultValue={query.get('water_type') || ''}
        placeholder={t('exactType')}
      />
      <Field
        required={false}
        name="species"
        error={fieldError('species')}
        label={t('fishSpecies')}
        defaultValue={query.get('species') || ''}
        placeholder={t('exactSpecies')}
      />
      <Field
        required={false}
        name="difficulty"
        label={t('difficulty')}
        defaultValue={query.get('difficulty') || ''}
      >
        <option value="">{t('allLevels')}</option>
        {difficulties.map((level) => (
          <option key={level} value={level}>
            {option(level)}
          </option>
        ))}
      </Field>
      <Field required={false} name="sort" label={t('sortBy')} defaultValue={query.get('sort')}>
        {Object.entries(sorts).map(([value, label]) => (
          <option key={value} value={value}>
            {t(label)}
          </option>
        ))}
      </Field>
      <div className="actions">
        <Button type="submit">{t('search')}</Button>
        <Button
          variant="quiet"
          onClick={(e) => {
            e.currentTarget.form.reset()
            setError(null)
            apply({})
          }}
        >
          {t('reset')}
        </Button>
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
    <section>
      <div className="request-heading">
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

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
    <div className="spot-photo spot-placeholder">Photo unavailable</div>
  )
}

function Summary({ item, average = item.average_rating, count = item.favorite_count }) {
  return (
    <div className="spot-summary">
      <Badge>{item.water_type}</Badge>
      <Badge>{item.difficulty}</Badge>
      <span>
        Average rating <strong>{average === null ? 'Unrated' : average + ' / 5'}</strong>
      </span>
      <span>
        {count} {count === 1 ? 'favorite' : 'favorites'}
      </span>
    </div>
  )
}

function Details({ item, actions }) {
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
        <dt>Location ID</dt>
        <dd>#{item.id}</dd>
        <dt>Author</dt>
        <dd>User #{item.author_id}</dd>
        <dt>Latitude</dt>
        <dd>{item.latitude}</dd>
        <dt>Longitude</dt>
        <dd>{item.longitude}</dd>
        <dt>Target fish</dt>
        <dd>{item.target_fish.join(', ')}</dd>
        <dt>Season</dt>
        <dd>{item.season ?? 'Not specified'}</dd>
        <dt>Time of day</dt>
        <dd>{item.time_of_day ?? 'Not specified'}</dd>
        <dt>Trip duration</dt>
        <dd>{item.trip_duration ?? 'Not specified'}</dd>
        <dt>Recommended anglers</dt>
        <dd>{item.recommended_anglers ?? 'Not specified'}</dd>
        <dt>Equipment and bait</dt>
        <dd>{item.equipment ?? 'Not specified'}</dd>
        <dt>Fishing technique</dt>
        <dd>{item.technique_steps ?? 'Not specified'}</dd>
        <dt>Tags</dt>
        <dd>{item.tags.join(', ') || 'None'}</dd>
        <dt>Published</dt>
        <dd>
          <time dateTime={item.created_at}>{new Date(item.created_at).toLocaleString()}</time>
        </dd>
        <dt>Updated</dt>
        <dd>
          {item.updated_at ? (
            <time dateTime={item.updated_at}>{new Date(item.updated_at).toLocaleString()}</time>
          ) : (
            'No updates'
          )}
        </dd>
      </dl>
      <LocationComments locationId={item.id} />
    </article>
  )
}

function Results({ data, query, changePage, region, remove, busy }) {
  const count = useRef(null)
  useEffect(() => {
    if (document.activeElement === region.current) count.current?.focus()
  }, [region])
  if (!data.items.length)
    return (
      <PageState kind="empty">
        {data.total ? 'This page is empty.' : 'No fishing locations found.'}
        {data.total > 0 && <Button onClick={() => changePage(1)}>First page</Button>}
      </PageState>
    )
  return (
    <>
      <p role="status" ref={count} tabIndex={-1}>
        {data.total} {data.total === 1 ? 'location' : 'locations'}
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
                  aria-label={'Remove ' + item.name + ' from favorites'}
                  onClick={() => remove(item.id)}
                >
                  Remove from favorites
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
  if (!state) return <PageState kind="loading">Loading location data…</PageState>
  if (state.data) return children(state.data)
  const message =
    state.status === 404 && path.startsWith('/')
      ? 'Location not found or unavailable.'
      : [404, 405, 501].includes(state.status)
        ? 'Fishing locations are unavailable on this server.'
        : state.status === 422
          ? 'Check the location or search parameters.'
          : 'Could not load location data.'
  return (
    <PageState
      kind="error"
      retry={() => {
        setState(null)
        retry(attempt + 1)
      }}
    >
      {message}
    </PageState>
  )
}

export function LocationPage() {
  const { user, generation } = useAuth()
  const from = locationId(useLocation().state?.favoritesPage)
  const id = locationId(useParams().locationId)
  const [params] = useSearchParams()
  return (
    <>
      {from && (user?.role === ROLES.READER || user?.role === ROLES.AUTHOR) ? (
        <Link to={'/favorites?page=' + from}>Back to favorites</Link>
      ) : (
        <Link to={'/locations?' + locationQuery(params)}>Back to locations</Link>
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
        <PageState kind="error">Invalid location ID.</PageState>
      )}
    </>
  )
}

export function FavoritesPage() {
  const { user, generation } = useAuth()
  const [params, setParams] = useSearchParams()
  const page = locationId(params.get('page')) || 1
  const region = useRef(null)
  function changePage(next, replace = false) {
    region.current.focus()
    setParams({ page: String(next) }, { replace })
  }
  return (
    <section ref={region} tabIndex={-1} aria-label="Favorite locations">
      <h1>My favorites</h1>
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
  const [error, setError] = useState(null)
  const fieldError = (name) =>
    error?.name === name ? <span role="alert">{error.message}</span> : null
  function submit(event) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    for (const [name, max] of Object.entries(limits)) {
      if ([...form.get(name).trim()].length > max) {
        const field = event.currentTarget.elements.namedItem(name)
        setError({
          name,
          message: field.labels[0].textContent + ' must be at most ' + max + ' characters.',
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
      aria-label="Fishing locations"
      className="card spot-search"
      onSubmit={submit}
    >
      <Field
        required={false}
        type="search"
        name="q"
        error={fieldError('q')}
        label="Location name"
        defaultValue={query.get('q') || ''}
        placeholder="Search by name"
      />
      <Field
        required={false}
        name="water_type"
        error={fieldError('water_type')}
        label="Water type"
        defaultValue={query.get('water_type') || ''}
        placeholder="Exact type"
      />
      <Field
        required={false}
        name="species"
        error={fieldError('species')}
        label="Fish species"
        defaultValue={query.get('species') || ''}
        placeholder="Exact species"
      />
      <Field
        required={false}
        name="difficulty"
        label="Difficulty"
        defaultValue={query.get('difficulty') || ''}
      >
        <option value="">All levels</option>
        {difficulties.map((level) => (
          <option key={level} value={level}>
            {level[0].toUpperCase() + level.slice(1)}
          </option>
        ))}
      </Field>
      <Field required={false} name="sort" label="Sort by" defaultValue={query.get('sort')}>
        {Object.entries(sorts).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </Field>
      <div className="actions">
        <Button type="submit">Search</Button>
        <Button
          variant="quiet"
          onClick={(e) => {
            e.currentTarget.form.reset()
            setError(null)
            apply({})
          }}
        >
          Reset
        </Button>
      </div>
    </form>
  )
}

export function LocationsPage() {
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
        <h1>Fishing locations</h1>
        {user?.role === ROLES.AUTHOR && (
          <Link className="button" to="/locations/new">
            Add location
          </Link>
        )}
      </div>
      <Search key={'filters:' + params} query={query} apply={apply} />
      <section ref={region} tabIndex={-1} aria-label="Location results">
        <LocationRead path={'?' + query} key={'results:' + query}>
          {(data) => <Results data={data} query={query} changePage={changePage} region={region} />}
        </LocationRead>
      </section>
    </section>
  )
}

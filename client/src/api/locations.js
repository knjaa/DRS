import { api } from './http.js'
import { avatarSource as imageSource } from './profile.js'
import { pageSize, timestamp, validPage } from './adminValidation.js'

export const difficulties = ['beginner', 'intermediate', 'advanced']
export const sorts = { newest: 'Newest first', popular: 'Most favorites', rating: 'Highest rated' }
export const limits = { q: 200, water_type: 40, species: 120 }
const positive = (n) => Number.isInteger(n) && n > 0 && n <= 2147483647
const text = (value, max = Infinity) =>
  typeof value === 'string' && value.length > 0 && [...value].length <= max
const optional = (value, check) => value === null || check(value)
const words = (values) => Array.isArray(values) && values.every((value) => text(value))
const range = (value, min, max) => Number.isFinite(value) && value >= min && value <= max

function validLocation(row) {
  return (
    positive(row?.id) &&
    Object.keys(row).length === 20 &&
    positive(row.author_id) &&
    text(row.name, 200) &&
    range(row.latitude, -90, 90) &&
    range(row.longitude, -180, 180) &&
    text(row.water_type, 40) &&
    words(row.target_fish) &&
    row.target_fish.length > 0 &&
    optional(row.season, (v) => text(v, 120)) &&
    optional(row.time_of_day, (v) => text(v, 120)) &&
    optional(row.trip_duration, (v) => text(v, 80)) &&
    difficulties.includes(row.difficulty) &&
    optional(row.recommended_anglers, positive) &&
    optional(row.equipment, text) &&
    optional(row.technique_steps, text) &&
    words(row.tags) &&
    optional(
      row.image_url,
      (v) => text(v, 500) && /^(?:\/(?!\/)|https:\/\/[^/\s]+\/)\S+$/.test(v),
    ) &&
    timestamp(row.created_at) &&
    optional(row.updated_at, timestamp) &&
    optional(row.average_rating, (v) => range(v, 1, 5)) &&
    Number.isInteger(row.favorite_count) &&
    range(row.favorite_count, 0, 2147483647)
  )
}

export function locationId(raw) {
  return /^[1-9]\d*$/.test(raw) && positive(Number(raw)) ? Number(raw) : null
}

// Only forward contracted parameters from shareable URLs.
export function locationQuery(params) {
  const query = new URLSearchParams()
  const page = locationId(params.get('page')) || 1
  const size = locationId(params.get('page_size'))
  query.set('page', page)
  query.set('page_size', size && size <= 100 ? size : pageSize)
  for (const [key, max] of Object.entries(limits)) {
    const value = params.get(key)?.trim()
    if (text(value, max)) query.set(key, value)
  }
  const level = params.get('difficulty')
  if (difficulties.includes(level)) query.set('difficulty', level)
  const sort = params.get('sort')
  query.set('sort', Object.hasOwn(sorts, sort) ? sort : 'newest')
  return query
}

// UTC timestamps can have more precision than Date.parse preserves.
function rank(row, sort) {
  if (sort === 'popular') return row.favorite_count
  if (sort === 'rating') return row.average_rating ?? 0
  return creationTime(row.created_at)
}

export function creationTime(timestamp) {
  return timestamp
    .replace(/(?:Z|\+00:00)$/, '')
    .replace(/(\.\d*?)0+$/, '$1')
    .replace(/\.$/, '')
}

function matchesQuery(items, params) {
  const { q, water_type, difficulty, species, sort } = Object.fromEntries(params)
  return items.every((row, index) => {
    if (
      (q && !row.name.toLowerCase().includes(q.toLowerCase())) ||
      (water_type && row.water_type !== water_type) ||
      (difficulty && row.difficulty !== difficulty) ||
      (species && !row.target_fish.includes(species))
    )
      return false
    if (!index) return true
    const previous = items[index - 1]
    const a = rank(previous, sort)
    const b = rank(row, sort)
    return a > b || (a === b && previous.id < row.id)
  })
}

function validLocations(result, page, size) {
  return (
    validPage(result, page, size) &&
    result.items.every(validLocation) &&
    new Set(result.items.map((row) => row.id)).size === result.items.length
  )
}

// Never attach a session token to public location reads.
export async function readLocations(path, signal) {
  const result = await api('/locations' + path, {
    auth: false,
    signal,
    expectedStatus: 200,
    redirect: 'error',
  })
  if (path.startsWith('/')) {
    if (!validLocation(result) || result.id !== Number(path.slice(1)))
      throw new Error('Invalid location')
  } else {
    const params = new URLSearchParams(path)
    if (
      !validLocations(result, Number(params.get('page')), Number(params.get('page_size'))) ||
      !matchesQuery(result.items, params)
    )
      throw new Error('Invalid location page')
  }
  return result
}

export async function listFavorites(page, signal, size = pageSize) {
  const query = new URLSearchParams({ page, page_size: size })
  const data = await api('/users/me/favorites?' + query, {
    expectedStatus: 200,
    redirect: 'error',
    signal,
  })
  if (!validLocations(data, page, size) || data.items.some((item) => item.favorite_count === 0))
    throw new Error('Invalid favorites page')
  return data
}

// There is no single-location membership endpoint. Only a complete, consistent
// traversal can confirm absence. Never continue a scan with a different token.
export async function findFavorite(id, signal, isCurrent) {
  const seen = new Set()
  let total
  for (let page = 1; ; page++) {
    if (signal.aborted || !isCurrent()) throw new Error('Session changed')
    const data = await listFavorites(page, signal, 100)
    total ??= data.total
    if (data.total !== total || data.items.some((item) => seen.has(item.id)))
      throw new Error('Favorites changed during lookup')
    for (const item of data.items) {
      if (item.id === id) return item
      seen.add(item.id)
    }
    if (seen.size === total) return null
  }
}

export function changeFavorite(id, add, signal) {
  if (!positive(id) || typeof add !== 'boolean') throw new Error('Invalid favorite change')
  return api('/locations/' + id + '/favorite', {
    method: add ? 'PUT' : 'DELETE',
    signal,
    redirect: 'error',
    expectedStatus: 204,
  })
}

// The proposed PUT confirms the caller's value only. The average belongs to GET location.
export async function rateLocation(id, value, signal) {
  if (!positive(id) || !Number.isInteger(value) || !range(value, 1, 5))
    throw new Error('Invalid rating')
  const result = await api('/locations/' + id + '/rating', {
    method: 'PUT',
    body: { value },
    expectedStatus: 200,
    redirect: 'error',
    signal,
  })
  if (result?.value !== value || Object.keys(result).length !== 1)
    throw new Error('Unconfirmed rating')
  return result.value
}

// Only editable fields may become multipart parts. Identity comes from the JWT.
export const locationFields = {
  name: 'Location name',
  latitude: 'Latitude',
  longitude: 'Longitude',
  water_type: 'Water type',
  target_fish: 'Target fish',
  season: 'Season',
  time_of_day: 'Time of day',
  trip_duration: 'Trip duration',
  difficulty: 'Difficulty',
  recommended_anglers: 'Recommended anglers',
  equipment: 'Equipment and bait',
  technique_steps: 'Fishing technique',
  tags: 'Tags',
}
const lengths = { name: 200, water_type: 40, season: 120, time_of_day: 120, trip_duration: 80 }
const normalize = (value) => (typeof value === 'string' ? value.replace(/\r\n?/g, '\n') : value)
const same = (a, b) => JSON.stringify(normalize(a)) === JSON.stringify(normalize(b))

export function locationChanges(form, previous, file) {
  const errors = {}
  const changes = {}
  for (const key of Object.keys(locationFields)) {
    const before = previous?.[key]
    const input = form.get(key)
    if (
      previous &&
      input === normalize(Array.isArray(before) ? before.join('\n') : String(before ?? ''))
    )
      continue
    const raw = input.trim()
    let value = raw
    if (key === 'target_fish' || key === 'tags') {
      value = raw
        .split(/\r?\n/)
        .map((entry) => entry.trim())
        .filter(Boolean)
      if (!value.length) {
        if (key === 'target_fish') errors[key] = 'Enter at least one species.'
        else if (before?.length) changes.tags = []
        continue
      }
    } else if (!raw) {
      if (!previous || before !== null) errors[key] = 'This field is required.'
      continue
    } else if (key === 'latitude' || key === 'longitude') {
      const bound = key === 'latitude' ? 90 : 180
      value = Number(raw)
      if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) || !range(value, -bound, bound))
        errors[key] = 'Enter a decimal number from −' + bound + ' to ' + bound + '.'
    } else if (key === 'recommended_anglers') {
      value = Number(raw)
      if (!/^\d+$/.test(raw) || !positive(value))
        errors[key] = 'Enter a whole number from 1 to 2147483647.'
    } else if (key === 'difficulty' && !difficulties.includes(value))
      errors[key] = 'Choose a difficulty.'
    else if (lengths[key] && !text(value, lengths[key]))
      errors[key] = 'Use at most ' + lengths[key] + ' characters.'
    if (!same(value, before)) changes[key] = value
  }
  if (!previous && !file) errors.image = 'Choose a location image.'
  return { changes, errors }
}

function decimal(value) {
  // Small coordinates can stringify in exponent notation. Expand them for multipart.
  const [base, power] = String(Math.abs(value)).split('e-')
  return power
    ? (value < 0 ? '-' : '') + '0.' + '0'.repeat(Number(power) - 1) + base.replace('.', '')
    : String(value)
}

export async function saveLocation(owner, previous, changes, file, signal) {
  const body = new FormData()
  for (const key of Object.keys(locationFields)) {
    if (!Object.hasOwn(changes, key)) continue
    const value = changes[key]
    if (key === 'tags' && previous && value.length === 0) body.append('clear_tags', 'true')
    for (const part of Array.isArray(value) ? value : [value])
      body.append(key, typeof part === 'number' ? decimal(part) : part)
  }
  if (file) body.append('image', file)
  if (
    (previous && previous.author_id !== owner) ||
    (!previous && !file) ||
    ![...body.keys()].length
  )
    throw new Error('Invalid location write')
  const result = await api(previous ? '/locations/' + previous.id : '/locations', {
    method: previous ? 'PATCH' : 'POST',
    body,
    signal,
    redirect: 'error',
    expectedStatus: previous ? 200 : 201,
  })
  if (
    !validLocation(result) ||
    result.author_id !== owner ||
    (previous && result.id !== previous.id) ||
    (file && (!imageSource(result.image_url) || result.image_url === previous?.image_url)) ||
    !Object.entries(changes).every(([key, value]) => same(result[key], value))
  )
    throw new Error('Unconfirmed location write')
  return result
}

export function deleteLocation(owner, item, signal) {
  if (item.author_id !== owner || !positive(item.id)) throw new Error('Invalid deletion target')
  return api('/locations/' + item.id, {
    method: 'DELETE',
    signal,
    redirect: 'error',
    expectedStatus: 204,
  })
}

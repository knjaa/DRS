import { api } from './http.js'
import { creationTime } from './locations.js'
import { pageSize, timestamp, validPage } from './adminValidation.js'
import { avatarSource as imageSource } from './profile.js'

const validId = (value) => Number.isInteger(value) && value >= 1 && value <= 2147483647
const nonblank = (value) => typeof value === 'string' && !!value.trim()
const normalize = (value) => value.replace(/\r\n?/g, '\n')

function path(locationId) {
  if (!validId(locationId)) throw new Error('Invalid location ID')
  return '/locations/' + locationId + '/comments'
}

function validComment(row, locationId) {
  return (
    validId(row?.id) &&
    Object.keys(row).length === 7 &&
    validId(row.user_id) &&
    row.location_id === locationId &&
    timestamp(row.created_at) &&
    nonblank(row.title) &&
    [...row.title].length <= 200 &&
    nonblank(row.text) &&
    (row.image_url === null ||
      (typeof row.image_url === 'string' &&
        row.image_url.length <= 500 &&
        /^(?:\/(?!\/)|https:\/\/[^/\s]+\/)\S+$/.test(row.image_url)))
  )
}

export async function listComments(locationId, page, signal) {
  const params = new URLSearchParams({ page, page_size: pageSize })
  const result = await api(path(locationId) + '?' + params, {
    auth: false,
    signal,
    expectedStatus: 200,
    redirect: 'error',
  })
  if (
    !validPage(result, page) ||
    !result.items.every(
      (row, i, items) =>
        validComment(row, locationId) &&
        (!i || creationTime(row.created_at) <= creationTime(items[i - 1].created_at)),
    ) ||
    new Set(result.items.map((row) => row.id)).size !== result.items.length
  )
    throw new Error('Invalid comment page')
  return result
}

export function commentErrors(title, text) {
  const errors = {}
  if (!title.trim()) errors.title = 'Enter a title.'
  else if ([...title.trim()].length > 200) errors.title = 'Use at most 200 characters.'
  if (!text.trim()) errors.text = 'Enter a comment.'
  return errors
}

// Identity comes from the token. The browser sets the multipart boundary.
export async function createComment(locationId, userId, title, text, image, signal) {
  if (Object.keys(commentErrors(title, text)).length) throw new Error('Invalid comment')
  const body = new FormData()
  body.append('title', title.trim())
  body.append('text', text.trim())
  if (image) body.append('image', image)
  const row = await api(path(locationId), {
    method: 'POST',
    body,
    signal,
    expectedStatus: 201,
    redirect: 'error',
  })
  if (
    !validComment(row, locationId) ||
    row.user_id !== userId ||
    row.title !== title.trim() ||
    normalize(row.text) !== normalize(text.trim()) ||
    (image ? !imageSource(row.image_url) : row.image_url !== null)
  )
    throw new Error('Unconfirmed comment')
  return row
}

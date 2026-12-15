import { api } from './http.js'

import { validPage, pageSize, timestamp } from './adminValidation.js'

function validUser(item) {
  return (
    Number.isInteger(item?.id) &&
    item.id > 0 &&
    item.id <= 2147483647 &&
    Object.keys(item).length === 7 &&
    [item.first_name, item.last_name].every(
      (name) => typeof name === 'string' && name.trim() && [...name].length <= 80,
    ) &&
    typeof item.email === 'string' &&
    item.email.length <= 255 &&
    /^[^@\s]+@[^@\s]+$/.test(item.email) &&
    ['reader', 'author', 'admin'].includes(item.role) &&
    (item.avatar_url === null ||
      (typeof item.avatar_url === 'string' &&
        /^(?:\/(?!\/)|https:\/\/[^/\s]+\/)\S+$/.test(item.avatar_url) &&
        [...item.avatar_url].length <= 500)) &&
    timestamp(item.created_at)
  )
}

// Proposed endpoints. The server must authorize each request against the current roles.
export async function listUsers(page, signal) {
  const query = new URLSearchParams({ page, page_size: pageSize })
  const data = await api('/users?' + query, { signal, expectedStatus: 200 })
  if (
    !validPage(data, page) ||
    !data.items.every((item, i, items) => validUser(item) && (!i || items[i - 1].id < item.id))
  )
    throw new Error('Invalid user list')
  return data
}

export function canDelete(item, currentId) {
  return item.id !== currentId && ['reader', 'author'].includes(item.role)
}

export function deleteUser(item, currentId, signal) {
  if (!validUser(item) || !canDelete(item, currentId)) throw new Error('Invalid deletion target')
  return api('/users/' + item.id, {
    method: 'DELETE',
    redirect: 'error',
    signal,
    expectedStatus: 204,
  })
}

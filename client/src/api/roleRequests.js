import { api } from './http.js'

import { validPage, pageSize, timestamp } from './adminValidation.js'

function validRequest(item, owner) {
  if (
    !Number.isSafeInteger(item?.id) ||
    item.id < 1 ||
    item.id > 2147483647 ||
    !Number.isInteger(item.user_id) ||
    item.user_id < 1 ||
    item.user_id > 2147483647 ||
    item.user_id !== owner ||
    !timestamp(item.created_at) ||
    Object.keys(item).length !== 6
  )
    return false
  if (item.status === 'pending') return item.decided_at === null && item.rejection_reason === null
  if (!timestamp(item.decided_at) || Date.parse(item.decided_at) < Date.parse(item.created_at))
    return false
  if (item.status === 'approved') return item.rejection_reason === null
  return (
    item.status === 'rejected' &&
    typeof item.rejection_reason === 'string' &&
    !!item.rejection_reason.trim()
  )
}

// These operations are proposed. The caller is identified by the JWT alone.
export async function latestRequest(owner, signal) {
  const result = await api('/role-requests/me?page=1&page_size=1', { signal, expectedStatus: 200 })
  if (!validPage(result, 1, 1) || (result.total && !validRequest(result.items[0], owner)))
    throw new Error('Invalid request history')
  return result.items[0] ?? null
}

export async function requestAuthor(owner, signal) {
  const result = await api('/role-requests', {
    method: 'POST',
    redirect: 'error',
    signal,
    expectedStatus: 201,
  })
  if (!validRequest(result, owner) || result.status !== 'pending')
    throw new Error('Unconfirmed request')
  return result
}

export async function listRequests(page, status, signal) {
  const query = new URLSearchParams({ page, page_size: pageSize })
  if (status) query.set('status', status)
  const result = await api('/role-requests?' + query, { signal, expectedStatus: 200 })
  if (
    !validPage(result, page) ||
    !result.items.every(
      (item, i, items) =>
        validRequest(item, item?.user_id) &&
        (!status || item.status === status) &&
        (!i || Date.parse(item.created_at) <= Date.parse(items[i - 1].created_at)),
    ) ||
    new Set(result.items.map((item) => item.id)).size !== result.items.length
  )
    throw new Error('Invalid request list')
  return result
}

export async function decideRequest(item, status, reason, signal) {
  if (
    !validRequest(item, item?.user_id) ||
    item.status !== 'pending' ||
    !['approved', 'rejected'].includes(status) ||
    (status === 'rejected' && !reason?.trim())
  )
    throw new Error('Invalid decision')
  const body = status === 'approved' ? { status } : { status, rejection_reason: reason.trim() }
  const result = await api('/role-requests/' + item.id, {
    method: 'PATCH',
    redirect: 'error',
    body,
    signal,
    expectedStatus: 200,
  })
  if (
    !validRequest(result, item.user_id) ||
    result.id !== item.id ||
    result.created_at !== item.created_at ||
    result.status !== status ||
    result.rejection_reason !== (body.rejection_reason ?? null)
  )
    throw new Error('Unconfirmed decision')
  return result
}

import { api, ApiError } from './http.js'
import { profileFields } from '../auth/validation.js'

// GET /users/me is live in AuthContext. These two writes are proposed in OpenAPI.
export function updateProfile(changes, signal) {
  const fields = Object.keys(changes)
  if (
    !fields.length ||
    fields.some((name) => !profileFields.includes(name) || typeof changes[name] !== 'string')
  ) {
    throw new ApiError('Invalid profile fields', { status: 400 })
  }
  const body = Object.fromEntries(fields.map((name) => [name, changes[name]]))
  return api('/users/me', { method: 'PATCH', body, signal, expectedStatus: 200 })
}

export function replaceAvatar(file, signal) {
  const body = new FormData()
  body.append('image', file)
  return api('/users/me/avatar', { method: 'PUT', body, signal, expectedStatus: 200 })
}

// Local files belong to the Engine origin. Only render Cloudinary delivery URLs remotely.
export function avatarSource(path) {
  if (typeof path !== 'string') return null
  if (/^\/uploads\/[\w-]+\.(png|jpe?g|webp)$/i.test(path)) {
    return new URL(path, import.meta.env.VITE_API_BASE || window.location.origin).href
  }
  return /^https:\/\/res\.cloudinary\.com\/[\w-]+\/image\/upload\/v\d+\/drs\/[a-f0-9]{32}\.(png|jpg|webp)$/.test(
    path,
  )
    ? path
    : null
}

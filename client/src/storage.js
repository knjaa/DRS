// Blocked site storage can throw even when reading window.localStorage.
export function readStored(key) {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

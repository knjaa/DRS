export const pageSize = 20

export function validPage(data, page, size = pageSize) {
  return (
    data?.page === page &&
    Object.keys(data).length === 4 &&
    data.page_size === size &&
    Number.isInteger(data.total) &&
    data.total >= 0 &&
    data.total <= 2147483647 &&
    Array.isArray(data.items) &&
    data.items.length === Math.min(size, Math.max(0, data.total - (page - 1) * size))
  )
}

// Date.parse alone accepts missing seconds and rolls invalid dates into the next month.
export function timestamp(value) {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|\+00:00)$/.test(value)
  )
    return false
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(value.slice(0, 10))
}

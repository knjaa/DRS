import { createContext } from 'react'
import { socket } from './socket.js'
import { listRequests } from './roleRequests.js'

export const RoleNotifications = createContext(null)

function validEvent(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    Object.hasOwn(value, 'id') &&
    Number.isInteger(value.id) &&
    value.id >= 1 &&
    value.id <= 2147483647
  )
}

// One coordinator per administrator session. The header and the visible pending
// page share a single REST read, including during reconnects.
export function createRoleNotifications(isCurrent, refreshUser, onCount, onOffline) {
  let view = null
  let active = null
  let syncing = false
  let timer = null
  let dirty = false
  let paused = false
  let listening = false
  const recent = new Set()

  function cancel() {
    clearTimeout(timer)
    timer = null
    active?.abort()
    active = null
    syncing = false
  }

  function schedule() {
    dirty = true
    if (listening && !active && !paused && timer === null) timer = setTimeout(() => load(true), 100)
  }

  async function load(sync, current = view) {
    cancel()
    if (!isCurrent()) return
    dirty = false
    const read = new AbortController()
    active = read
    syncing = sync
    const live = () => !read.signal.aborted && isCurrent()
    // An all-status or historical view cannot supply the pending count.
    const pending = current?.status === 'pending'
    try {
      if (sync && !pending) {
        const data = await listRequests(1, 'pending', read.signal)
        if (!live()) return
        onCount(data.total)
      }
      if (current) {
        const data = await listRequests(current.page, current.status, read.signal)
        if (!live()) return
        if (pending) onCount(data.total)
        current.success(data)
      }
    } catch (err) {
      if (!live()) return
      if (sync || pending || err.status === 403) onCount(null)
      const affected = err.status === 403 ? view : current
      affected?.failure(err.status)
      if (err.status === 403) void refreshUser()
    } finally {
      if (active === read) {
        active = null
        if (dirty) schedule()
      }
    }
  }

  function receive(...args) {
    const [event] = args
    if (
      !listening ||
      !isCurrent() ||
      !socket.connected ||
      args.length !== 1 ||
      !validEvent(event) ||
      recent.has(event.id)
    )
      return
    recent.add(event.id)
    if (recent.size > 512) recent.delete(recent.values().next().value)
    schedule()
  }
  function connected() {
    if (!isCurrent()) return
    onOffline(false)
    schedule()
  }
  function disconnected() {
    if (isCurrent()) onOffline(true)
  }

  return {
    start() {
      listening = true
      onOffline(!socket.connected)
      socket.on('role_request:new', receive)
      socket.on('connect', connected)
      socket.on('disconnect', disconnected)
      socket.on('connect_error', disconnected)
      if (socket.connected && !view) schedule()
      return () => {
        listening = false
        dirty = false
        socket.off('role_request:new', receive)
        socket.off('connect', connected)
        socket.off('disconnect', disconnected)
        socket.off('connect_error', disconnected)
        cancel()
        recent.clear()
      }
    },
    watch(next) {
      view = next
      load(dirty || Boolean(active && syncing))
      return () => {
        view = null
        if (active && syncing) dirty = true
        cancel()
        if (dirty) schedule()
      }
    },
    pause() {
      if (active) dirty = true
      paused = true
      cancel()
    },
    denied() {
      dirty = false
      onCount(null)
    },
    resume(updateCount) {
      paused = false
      if (dirty) schedule()
      else if (updateCount) load(true, null)
    },
  }
}

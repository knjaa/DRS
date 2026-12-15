import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../auth/AuthContext.jsx'
import { listUsers, canDelete, deleteUser } from '../api/users.js'
import { pageSize } from '../api/adminValidation.js'
import { Badge, Button, ConfirmDialog, PageState, Pagination } from '../components/Controls.jsx'

function UserCard({ item, currentId, disabled, remove }) {
  const name = item.first_name + ' ' + item.last_name
  return (
    <article className="request-card">
      <div className="request-heading">
        <h2>
          <bdi>{name}</bdi> #{item.id}
        </h2>
        <Badge>{item.role}</Badge>
      </div>
      <p>
        <bdi>{item.email}</bdi>
      </p>
      <p>
        Joined{' '}
        <time dateTime={item.created_at}>{new Date(item.created_at).toLocaleDateString()}</time>
      </p>
      {canDelete(item, currentId) ? (
        <ConfirmDialog
          trigger={'Delete #' + item.id}
          title={'Delete account #' + item.id + '?'}
          confirmLabel="Delete account"
          disabled={disabled}
          onConfirm={() => remove(item)}
        >
          <p>
            <strong>
              <bdi>{name}</bdi>
            </strong>{' '}
            (<bdi>{item.email}</bdi>)
          </p>
          <p>
            This permanently deletes the account, its fishing locations and dependent catches. This
            cannot be undone.
          </p>
        </ConfirmDialog>
      ) : (
        <p>
          {currentId === item.id ? 'Your account' : 'Administrator account'} · Deletion unavailable
        </p>
      )}
    </article>
  )
}

function failure(status, deleting) {
  if (status === 403) return 'Access denied. Check your permissions.'
  if (status === 409) return 'Account conflict. Reload to check the current account state.'
  if (status === 404 && deleting)
    return 'Account or deletion endpoint unavailable. Reload to check the list.'
  if ([404, 405, 501].includes(status)) return 'User management is unavailable on this server.'
  if (status === 422 && deleting) return 'Deletion rejected. Reload to check the account.'
  return deleting
    ? 'Deletion not confirmed. Reload and verify the account before taking further action.'
    : 'Could not load users.'
}

function Directory({ currentId }) {
  const { isSessionCurrent, refreshUser } = useAuth()
  const [query, setQuery] = useState({ page: 1 })
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const write = useRef(null)
  const heading = useRef(null)
  const { page } = query

  useEffect(() => {
    const read = new AbortController()
    async function load() {
      try {
        if (!isSessionCurrent()) return
        const data = await listUsers(query.page, read.signal)
        if (read.signal.aborted || !isSessionCurrent()) return
        const last = Math.max(1, Math.ceil(data.total / pageSize))
        if (query.page > last) setQuery({ page: last })
        else setResult(data)
      } catch (err) {
        if (read.signal.aborted || !isSessionCurrent()) return
        setError(failure(err.status, false))
        if (err.status === 403) void refreshUser()
      }
    }
    load()
    return () => read.abort()
  }, [query, isSessionCurrent, refreshUser])
  useEffect(() => () => write.current?.abort(), [])

  function reload(nextPage, message = '') {
    if (write.current) return
    setResult(null)
    setError('')
    setNotice(message)
    setQuery({ page: nextPage })
  }

  async function remove(item) {
    if (write.current || error || !isSessionCurrent()) return
    const controller = new AbortController()
    write.current = controller
    setSaving(true)
    setNotice('')
    heading.current.focus()
    try {
      await deleteUser(item, currentId, controller.signal)
      if (controller.signal.aborted || !isSessionCurrent()) return
      write.current = null
      const last = Math.max(1, Math.ceil((result.total - 1) / pageSize))
      reload(Math.min(page, last), 'Account #' + item.id + ' deleted.')
    } catch (err) {
      if (controller.signal.aborted || !isSessionCurrent()) return
      setError(failure(err.status, true))
      if (err.status === 403) void refreshUser()
    } finally {
      write.current = null
      setSaving(false)
    }
  }

  return (
    <section className="card card-wide">
      <div className="request-heading">
        <h1 ref={heading} tabIndex={-1}>
          User management
        </h1>
        <Button
          variant="quiet"
          disabled={saving || (!result && !error)}
          onClick={() => reload(page)}
        >
          Reload
        </Button>
      </div>
      {notice && (
        <p role="status" className="message message-success">
          {notice}
        </p>
      )}
      {error && <PageState kind="error">{error}</PageState>}
      {saving && <PageState kind="loading">Deleting account…</PageState>}
      {!result && !error && <PageState kind="loading">Loading users…</PageState>}
      {result && (
        <>
          {!result.items.length && <PageState kind="empty">No users found.</PageState>}
          {result.items.map((item) => (
            <UserCard
              key={item.id}
              item={item}
              currentId={currentId}
              disabled={saving || !!error}
              remove={remove}
            />
          ))}
          <Pagination
            page={page}
            pageSize={pageSize}
            total={result.total}
            busy={saving}
            onPageChange={reload}
          />
        </>
      )}
    </section>
  )
}

export function UsersPage() {
  const { user, generation } = useAuth()
  return <Directory key={generation + ':' + user.id} currentId={user.id} />
}

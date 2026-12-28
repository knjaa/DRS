import { useLanguage } from '../preferences.jsx'
import { useEffect, useRef, useState } from 'react'
import { useAuth } from '../auth/AuthContext.jsx'
import { listUsers, canDelete, deleteUser } from '../api/users.js'
import { pageSize } from '../api/adminValidation.js'
import { Badge, Button, ConfirmDialog, PageState, Pagination } from '../components/Controls.jsx'

function UserCard({ item, currentId, disabled, remove }) {
  const { t, date } = useLanguage()

  const name = item.first_name + ' ' + item.last_name
  return (
    <article className="request-card">
      <div className="request-heading">
        <h2>
          <bdi>{name}</bdi> #{item.id}
        </h2>
        <Badge>{t(item.role)}</Badge>
      </div>
      <p>
        <bdi>{item.email}</bdi>
      </p>
      <p>
        {t('joined')} <time dateTime={item.created_at}>{date(item.created_at)}</time>
      </p>
      {canDelete(item, currentId) ? (
        <ConfirmDialog
          trigger={t('deleteId') + item.id}
          title={t('deleteAccountId') + item.id + '?'}
          confirmLabel={t('deleteAccount')}
          disabled={disabled}
          onConfirm={() => remove(item)}
        >
          <p>
            <strong>
              <bdi>{name}</bdi>
            </strong>{' '}
            (<bdi>{item.email}</bdi>)
          </p>
          <p>{t('deleteWarning')}</p>
        </ConfirmDialog>
      ) : (
        <p>
          {currentId === item.id ? t('yourAccount') : t('administrator')} {t('noDelete')}
        </p>
      )}
    </article>
  )
}

function failure(status, deleting) {
  if (status === 403) return 'accessDenied'
  if (status === 409) return 'accountConflict'
  if (status === 404 && deleting) return 'deletionUnavailable'
  if ([404, 405, 501].includes(status)) return 'usersUnavailable'
  if (status === 422 && deleting) return 'deleteRejected'
  return deleting ? 'deleteUnknown' : 'usersFailed'
}

function Directory({ currentId }) {
  const { t } = useLanguage()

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
      reload(Math.min(page, last), { key: 'deletedAccount', id: item.id })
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
          {t('manageUsers')}
        </h1>
        <Button
          variant="quiet"
          disabled={saving || (!result && !error)}
          onClick={() => reload(page)}
        >
          {t('reload')}
        </Button>
      </div>
      {notice && (
        <p role="status" className="message message-success">
          {t(notice)}
        </p>
      )}
      {error && <PageState kind="error">{t(error)}</PageState>}
      {saving && <PageState kind="loading">{t('deletingAccount')}</PageState>}
      {!result && !error && <PageState kind="loading">{t('loadingUsers')}</PageState>}
      {result && (
        <>
          {!result.items.length && <PageState kind="empty">{t('noUsers')}</PageState>}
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

import { useContext, useEffect, useRef, useState } from 'react'
import { useAuth } from '../auth/AuthContext.jsx'
import { RoleNotifications } from '../api/roleNotifications.js'
import { decideRequest } from '../api/roleRequests.js'
import { pageSize } from '../api/adminValidation.js'
import { Badge, Button, ConfirmDialog, PageState, Pagination } from '../components/Controls.jsx'
import { Field } from '../components/Field.jsx'

function RequestCard({ item, disabled, decide }) {
  const [reason, setReason] = useState('')
  const applicant = 'User #' + item.user_id
  return (
    <article className="request-card" aria-labelledby={'request-' + item.id}>
      <div className="request-heading">
        <h2 id={'request-' + item.id}>Request #{item.id}</h2>
        <Badge
          tone={
            item.status === 'approved'
              ? 'success'
              : item.status === 'rejected'
                ? 'error'
                : 'neutral'
          }
        >
          {item.status}
        </Badge>
      </div>
      <p>
        Applicant: <strong>{applicant}</strong>
      </p>
      <p>
        Submitted{' '}
        <time dateTime={item.created_at}>{new Date(item.created_at).toLocaleString()}</time>
      </p>
      {item.decided_at && (
        <p>
          Decided{' '}
          <time dateTime={item.decided_at}>{new Date(item.decided_at).toLocaleString()}</time>
        </p>
      )}
      {item.rejection_reason && <p>Reason: {item.rejection_reason}</p>}
      {item.status === 'pending' && (
        <div className="actions">
          <ConfirmDialog
            trigger="Approve"
            title={'Approve request #' + item.id + '?'}
            confirmLabel="Confirm approval"
            confirmVariant="primary"
            disabled={disabled}
            onConfirm={() => decide(item, 'approved')}
          >
            Allow {applicant} to publish fishing locations?
          </ConfirmDialog>
          <ConfirmDialog
            trigger="Reject"
            title={'Reject request #' + item.id + '?'}
            confirmLabel="Confirm rejection"
            disabled={disabled}
            onClose={() => setReason('')}
            confirmDisabled={!reason.trim()}
            onConfirm={() => decide(item, 'rejected', reason)}
          >
            <p>Explain the decision to {applicant}.</p>
            <Field
              label="Rejection reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              hint="A reason is required."
              error={reason && !reason.trim() ? 'Enter a nonblank reason.' : null}
            />
          </ConfirmDialog>
        </div>
      )}
    </article>
  )
}

function failure(status, writing) {
  if (status === 403) return 'You no longer have permission to manage requests.'
  if (writing && status === 409)
    return 'Another administrator has already processed this request. Reload to see the decision.'
  if (writing && status === 404)
    return 'The request or decision endpoint is unavailable. Reload before continuing.'
  if ([404, 405, 501].includes(status))
    return 'Role request management is unavailable on this server.'
  return writing
    ? 'Decision not confirmed. Reload to check the current status before retrying.'
    : 'Could not load role requests.'
}

function Management() {
  const feed = useContext(RoleNotifications)
  const { isSessionCurrent, refreshUser } = useAuth()
  const [query, setQuery] = useState({ page: 1, status: 'pending' })
  const [result, setResult] = useState(null)
  const [error, setError] = useState('')
  const [decisionError, setDecisionError] = useState('')
  const [notice, setNotice] = useState('')
  const [saving, setSaving] = useState(false)
  const write = useRef(null)
  const heading = useRef(null)
  const { page, status } = query

  useEffect(() => {
    return feed.watch({
      page,
      status,
      success(data) {
        setError('')
        if (page > 1 && !data.items.length) {
          setResult(null)
          setQuery({ page: Math.max(1, Math.ceil(data.total / pageSize)), status })
          return
        }
        setResult(data)
      },
      failure(code) {
        setResult(null)
        setError(failure(code, false))
      },
    })
  }, [feed, query, page, status])

  useEffect(
    () => () => {
      if (write.current) {
        write.current.abort()
        feed.resume(false)
      }
    },
    [feed],
  )

  function reload(nextPage = page, nextStatus = status, message = '') {
    if (write.current) return
    setNotice(message)
    setError('')
    setDecisionError('')
    setResult(null)
    setQuery({ page: nextPage, status: nextStatus })
  }

  async function decide(item, decision, reason) {
    if (write.current || error || decisionError || !isSessionCurrent()) return
    const controller = new AbortController()
    write.current = controller
    feed.pause()
    let refreshCount = false
    setSaving(true)
    setNotice('')
    heading.current.focus()
    try {
      const updated = await decideRequest(item, decision, reason, controller.signal)
      if (controller.signal.aborted || !isSessionCurrent()) return
      const message = 'Request #' + updated.id + ' ' + updated.status + '.'
      if (status === 'pending') {
        write.current = null
        reload(page, status, message)
      } else {
        refreshCount = true
        setResult({
          ...result,
          items: result.items.map((row) => (row.id === updated.id ? updated : row)),
        })
        setNotice(message)
      }
    } catch (err) {
      if (controller.signal.aborted || !isSessionCurrent()) return
      if (err.status === 403) {
        feed.denied()
        setResult(null)
      }
      setDecisionError(failure(err.status, true))
      if (err.status === 403) void refreshUser()
    } finally {
      if (!controller.signal.aborted && isSessionCurrent()) feed.resume(refreshCount)
      write.current = null
      setSaving(false)
    }
  }

  return (
    <section className="card card-wide">
      <h1 ref={heading} tabIndex={-1}>
        Author role requests
      </h1>
      <div className="request-heading">
        <div className="field">
          <label htmlFor="request-filter">Request status</label>
          <select
            id="request-filter"
            value={status}
            disabled={saving}
            onChange={(e) => reload(1, e.target.value)}
          >
            <option value="">All statuses</option>
            <option value="pending">Pending</option>
            <option value="approved">Approved</option>
            <option value="rejected">Rejected</option>
          </select>
        </div>
        <Button
          variant="quiet"
          disabled={saving || (!result && !error && !decisionError)}
          onClick={() => reload()}
        >
          Reload
        </Button>
      </div>
      {notice && (
        <p role="status" className="message message-success">
          {notice}
        </p>
      )}
      {decisionError && <PageState kind="error">{decisionError}</PageState>}
      {error && <PageState kind="error">{error}</PageState>}
      {saving && <PageState kind="loading">Saving decision…</PageState>}
      {!result && !error && !decisionError && (
        <PageState kind="loading">Loading requests…</PageState>
      )}
      {result && (
        <>
          {!result.items.length && (
            <PageState kind="empty">No requests match this filter.</PageState>
          )}
          {result.items.map((item) => (
            <RequestCard
              key={item.id + ':' + item.user_id + ':' + item.created_at}
              item={item}
              disabled={saving || !!error || !!decisionError}
              decide={decide}
            />
          ))}
          <Pagination
            page={page}
            total={result.total}
            pageSize={pageSize}
            busy={saving}
            onPageChange={(next) => reload(next)}
          />
        </>
      )}
    </section>
  )
}

export function RoleRequestsPage() {
  const { user, generation } = useAuth()
  return <Management key={generation + ':' + user.id} />
}

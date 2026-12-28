import { useLanguage } from '../preferences.jsx'
import { useContext, useEffect, useRef, useState } from 'react'
import { useAuth } from '../auth/AuthContext.jsx'
import { RoleNotifications } from '../api/roleNotifications.js'
import { decideRequest } from '../api/roleRequests.js'
import { pageSize } from '../api/adminValidation.js'
import { Badge, Button, ConfirmDialog, PageState, Pagination } from '../components/Controls.jsx'
import { Field } from '../components/Field.jsx'

function RequestCard({ item, disabled, decide }) {
  const { t, dateTime } = useLanguage()

  const [reason, setReason] = useState('')
  const applicant = t('userNumber') + item.user_id
  return (
    <article className="request-card" aria-labelledby={'request-' + item.id}>
      <div className="request-heading">
        <h2 id={'request-' + item.id}>
          {t('requestNumber')}
          {item.id}
        </h2>
        <Badge
          tone={
            item.status === 'approved'
              ? 'success'
              : item.status === 'rejected'
                ? 'error'
                : 'neutral'
          }
        >
          {t(item.status)}
        </Badge>
      </div>
      <p>
        {t('applicant')} <strong>{applicant}</strong>
      </p>
      <p>
        {t('submitted')} <time dateTime={item.created_at}>{dateTime(item.created_at)}</time>
      </p>
      {item.decided_at && (
        <p>
          {t('decided')} <time dateTime={item.decided_at}>{dateTime(item.decided_at)}</time>
        </p>
      )}
      {item.rejection_reason && (
        <p>
          {t('reason')} {item.rejection_reason}
        </p>
      )}
      {item.status === 'pending' && (
        <div className="actions">
          <ConfirmDialog
            trigger={t('approve')}
            title={t('approveRequest') + item.id + '?'}
            confirmLabel={t('confirmApproval')}
            confirmVariant="primary"
            disabled={disabled}
            onConfirm={() => decide(item, 'approved')}
          >
            {t('allow')} {applicant} {t('publishQuestion')}
          </ConfirmDialog>
          <ConfirmDialog
            trigger={t('reject')}
            title={t('rejectRequest') + item.id + '?'}
            confirmLabel={t('confirmRejection')}
            disabled={disabled}
            onClose={() => setReason('')}
            confirmDisabled={!reason.trim()}
            onConfirm={() => decide(item, 'rejected', reason)}
          >
            <p>
              {t('explainDecision')} {applicant}.
            </p>
            <Field
              label={t('rejectionReason')}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              hint={t('reasonRequired')}
              error={reason && !reason.trim() ? 'reasonInvalid' : null}
            />
          </ConfirmDialog>
        </div>
      )}
    </article>
  )
}

function failure(status, writing) {
  if (status === 403) return 'requestsDenied'
  if (writing && status === 409) return 'alreadyDecided'
  if (writing && status === 404) return 'decisionUnavailable'
  if ([404, 405, 501].includes(status)) return 'managementUnavailable'
  return writing ? 'decisionUnknown' : 'loadRequestsFailed'
}

function Management() {
  const { t } = useLanguage()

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
      const message = { key: 'decisionSaved', id: updated.id, status: updated.status }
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
        {t('authorRequests')}
      </h1>
      <div className="request-heading">
        <div className="field">
          <label htmlFor="request-filter">{t('requestStatus')}</label>
          <select
            id="request-filter"
            value={status}
            disabled={saving}
            onChange={(e) => reload(1, e.target.value)}
          >
            <option value="">{t('allStatuses')}</option>
            <option value="pending">{t('pendingLabel')}</option>
            <option value="approved">{t('approvedLabel')}</option>
            <option value="rejected">{t('rejectedLabel')}</option>
          </select>
        </div>
        <Button
          variant="quiet"
          disabled={saving || (!result && !error && !decisionError)}
          onClick={() => reload()}
        >
          {t('reload')}
        </Button>
      </div>
      {notice && (
        <p role="status" className="message message-success">
          {t(notice.key, { id: notice.id, status: t(notice.status) })}
        </p>
      )}
      {decisionError && <PageState kind="error">{t(decisionError)}</PageState>}
      {error && <PageState kind="error">{t(error)}</PageState>}
      {saving && <PageState kind="loading">{t('savingDecision')}</PageState>}
      {!result && !error && !decisionError && (
        <PageState kind="loading">{t('loadingRequests')}</PageState>
      )}
      {result && (
        <>
          {!result.items.length && <PageState kind="empty">{t('noMatches')}</PageState>}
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

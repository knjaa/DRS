import { useLanguage } from '../preferences.jsx'
import { useEffect, useRef, useState } from 'react'
import { ROLES, useAuth } from '../auth/AuthContext.jsx'
import { latestRequest, requestAuthor } from '../api/roleRequests.js'
import { Badge, Button, ConfirmDialog, PageState } from './Controls.jsx'

function failure(status, sending) {
  if ([404, 405, 501].includes(status)) return 'requestUnavailable'
  if (status === 403) return 'actionDenied'
  if (sending && status === 409) return 'alreadyPending'
  return sending ? 'requestUnconfirmed' : 'requestCheckFailed'
}

export function AuthorRequest() {
  const { t } = useLanguage()

  const { user, isSessionCurrent, refreshUser } = useAuth()
  const [state, setState] = useState({ phase: 'idle' })
  const active = useRef(null)
  const checkButton = useRef(null)
  useEffect(() => () => active.current?.abort(), [])
  const { phase, item, error } = state
  const busy = phase === 'checking' || phase === 'sending'
  const eligible = phase === 'ready' && (!item || item.status === 'rejected')
  if (user.role !== ROLES.READER) return null

  async function run(sending) {
    if (active.current || (sending && !eligible)) return
    if (!isSessionCurrent()) {
      setState({ phase: 'error', error: 'accountChanged' })
      return
    }
    const controller = new AbortController()
    active.current = controller
    const current = () => {
      if (controller.signal.aborted) return false
      if (isSessionCurrent()) return true
      setState({ phase: 'error', error: 'accountChanged' })
      return false
    }
    setState({ phase: sending ? 'sending' : 'checking' })
    try {
      const result = await (sending ? requestAuthor : latestRequest)(user.id, controller.signal)
      if (!current()) return
      setState({ phase: 'ready', item: result, sent: sending })
      if (result?.status === 'approved') void refreshUser()
    } catch (err) {
      if (!current()) return
      setState({ phase: 'error', error: failure(err.status, sending) })
      if (err.status === 403) void refreshUser()
    } finally {
      active.current = null
    }
  }

  return (
    <section className="author-request" aria-labelledby="author-title">
      <h2 id="author-title">{t('authorAccess')}</h2>
      <p>{t('authorHelp')}</p>
      <div className="actions">
        <Button
          variant="quiet"
          buttonRef={checkButton}
          aria-disabled={busy}
          onClick={() => run(false)}
        >
          {t('checkStatus')}
        </Button>
        {eligible && (
          <ConfirmDialog
            trigger={t('requestAccess')}
            title={t('confirmAccess')}
            confirmLabel={t('sendRequest')}
            confirmVariant="primary"
            onConfirm={() => {
              checkButton.current.focus()
              run(true)
            }}
          >
            {t('requestPrompt')}
          </ConfirmDialog>
        )}
      </div>
      {busy && (
        <PageState kind="loading">
          {phase === 'sending' ? t('sendingRequest') : t('checkingRequest')}
        </PageState>
      )}
      {error && (
        <p className="message message-error" role="alert">
          {t(error)}
        </p>
      )}
      {phase === 'ready' && !item && <PageState kind="empty">{t('noRequests')}</PageState>}
      {item && (
        <div role="status" className="message">
          <Badge tone={item.status === 'rejected' ? 'error' : 'neutral'}>{t(item.status)}</Badge>
          {item.status === 'pending' && (
            <p>
              {state.sent ? t('submittedRequest') + ' ' : ''}
              {t('waiting')}
            </p>
          )}
          {item.status === 'rejected' && (
            <p>
              {t('rejection')} {item.rejection_reason}
            </p>
          )}
          {item.status === 'approved' && <p>{t('approvalPending')}</p>}
        </div>
      )}
    </section>
  )
}

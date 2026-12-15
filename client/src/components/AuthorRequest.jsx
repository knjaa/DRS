import { useEffect, useRef, useState } from 'react'
import { ROLES, useAuth } from '../auth/AuthContext.jsx'
import { latestRequest, requestAuthor } from '../api/roleRequests.js'
import { Badge, Button, ConfirmDialog, PageState } from './Controls.jsx'

function failure(status, sending) {
  if ([404, 405, 501].includes(status)) return 'Author requests are unavailable on this server.'
  if (status === 403) return 'You do not have permission to perform this action.'
  if (sending && status === 409)
    return 'A request is already pending. Check its status before continuing.'
  return sending
    ? 'Submission not confirmed. Check your request status before trying again.'
    : 'Could not verify your request status. Please try again.'
}

export function AuthorRequest() {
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
      setState({ phase: 'error', error: 'Your session changed. Reload your account.' })
      return
    }
    const controller = new AbortController()
    active.current = controller
    const current = () => {
      if (controller.signal.aborted) return false
      if (isSessionCurrent()) return true
      setState({ phase: 'error', error: 'Your session changed. Reload your account.' })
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
      <h2 id="author-title">Author access</h2>
      <p>Authors can publish fishing locations. An administrator reviews each request.</p>
      <div className="actions">
        <Button
          variant="quiet"
          buttonRef={checkButton}
          aria-disabled={busy}
          onClick={() => run(false)}
        >
          Check request status
        </Button>
        {eligible && (
          <ConfirmDialog
            trigger="Request author access"
            title="Request author access?"
            confirmLabel="Send request"
            confirmVariant="primary"
            onConfirm={() => {
              checkButton.current.focus()
              run(true)
            }}
          >
            Send your request to the administrators for review?
          </ConfirmDialog>
        )}
      </div>
      {busy && (
        <PageState kind="loading">
          {phase === 'sending' ? 'Sending request…' : 'Checking request status…'}
        </PageState>
      )}
      {error && (
        <p className="message message-error" role="alert">
          {error}
        </p>
      )}
      {phase === 'ready' && !item && (
        <PageState kind="empty">You have no author requests.</PageState>
      )}
      {item && (
        <div role="status" className="message">
          <Badge tone={item.status === 'rejected' ? 'error' : 'neutral'}>{item.status}</Badge>
          {item.status === 'pending' && (
            <p>{state.sent ? 'Request submitted. ' : ''}Waiting for administrator review.</p>
          )}
          {item.status === 'rejected' && <p>Reason for rejection: {item.rejection_reason}</p>}
          {item.status === 'approved' && (
            <p>Request approved. Author access requires confirmation from your account.</p>
          )}
        </div>
      )}
    </section>
  )
}

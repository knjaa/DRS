import { Link } from 'react-router'
import { useAuth } from '../auth/AuthContext.jsx'
import { Button, PageState } from './Controls.jsx'

export function SessionLoading() {
  return <PageState kind="loading">Checking your session…</PageState>
}

/** The stored session could not be checked; it may still be valid, so nothing is discarded. */
export function SessionUnavailable() {
  const { retry, logout } = useAuth()
  return (
    <PageState kind="error">
      <h1>We can’t check your session right now</h1>
      <p>The server did not respond as expected. You are still signed in on this device.</p>
      <div className="actions">
        <Button onClick={retry}>Try again</Button>
        <Button variant="quiet" onClick={logout}>
          Sign out
        </Button>
      </div>
    </PageState>
  )
}

export function Forbidden() {
  const { user } = useAuth()
  return (
    <section className="state">
      <h1>You don’t have access to this page</h1>
      <p>
        {user
          ? `Your account has the role “${user.role}”, which does not include this page.`
          : 'This page is limited to certain accounts.'}
      </p>
      <Link className="button" to="/">
        Back to home
      </Link>
    </section>
  )
}

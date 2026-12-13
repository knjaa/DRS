import { Link } from 'react-router'
import { useAuth } from '../auth/AuthContext.jsx'

export function SessionLoading() {
  return (
    <p className="state" role="status">
      Checking your session…
    </p>
  )
}

/** The stored session could not be checked; it may still be valid, so nothing is discarded. */
export function SessionUnavailable() {
  const { retry, logout } = useAuth()
  return (
    <section className="state" role="alert">
      <h1>We can’t check your session right now</h1>
      <p>The server did not respond as expected. You are still signed in on this device.</p>
      <div className="actions">
        <button type="button" className="button" onClick={retry}>
          Try again
        </button>
        <button type="button" className="button button-quiet" onClick={logout}>
          Sign out
        </button>
      </div>
    </section>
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

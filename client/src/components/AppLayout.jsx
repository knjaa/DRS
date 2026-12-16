import { useEffect, useMemo, useState } from 'react'
import { Link, NavLink, Outlet } from 'react-router'
import { createRoleNotifications, RoleNotifications } from '../api/roleNotifications.js'
import { ROLES, useAuth } from '../auth/AuthContext.jsx'
import { Badge, Button } from './Controls.jsx'
import { diagnosticsEnabled } from '../diagnostics.js'

const NOTICES = {
  expired: 'Your session expired after 60 minutes. Please sign in again.',
  rejected: 'Your session is no longer valid. Please sign in again.',
  // Another tab signed out, or was the first to notice that the session is over.
  ended_elsewhere: 'Your session has ended. Please sign in again.',
  revocation_unconfirmed:
    'You are signed out on this device, but the server could not confirm it. ' +
    'The old session may stay valid for up to 60 minutes after you signed in.',
}

const accounts = {
  [ROLES.READER]: 'reader profile',
  [ROLES.AUTHOR]: 'author profile',
  [ROLES.ADMIN]: 'admin account',
}

function Account() {
  const { status, user, logout } = useAuth()
  if (status === 'loading') return null
  if (status === 'anonymous') {
    return (
      <>
        <NavLink to="/login">Sign in</NavLink>
        <NavLink to="/register">Register</NavLink>
      </>
    )
  }
  return (
    <>
      {user && (
        <NavLink
          to="/account"
          className="account-link"
          aria-label={user.first_name + ' ' + (accounts[user.role] ?? 'Account')}
        >
          <span className="account-name">{user.first_name}</span>
          <Badge tone="header">{accounts[user.role] ?? 'Account'}</Badge>
        </NavLink>
      )}
      <Button variant="link" onClick={logout}>
        Sign out
      </Button>
    </>
  )
}

/** Header, navigation, session notices and the current page. */
export function AppLayout() {
  const { generation, user } = useAuth()
  const admin = user?.role === ROLES.ADMIN
  return <Layout key={admin ? generation + ':' + user.id : 'standard'} admin={admin} />
}

function Layout({ admin }) {
  const { notice, dismissNotice, isSessionCurrent, refreshUser, user } = useAuth()
  const [count, setCount] = useState(undefined)
  const [offline, setOffline] = useState(false)
  const feed = useMemo(
    () =>
      admin ? createRoleNotifications(isSessionCurrent, refreshUser, setCount, setOffline) : null,
    [admin, isSessionCurrent, refreshUser],
  )
  useEffect(() => feed?.start(), [feed])
  return (
    <div className="app">
      <button
        type="button"
        className="skip"
        onClick={() => document.getElementById('content').focus()}
      >
        Skip to content
      </button>
      <header className="site-header">
        <div className="site-header-inner">
          <Link to="/" className="brand">
            <svg viewBox="0 0 24 24" width="26" height="26" aria-hidden="true">
              <path d="M12 1v5M12 18v5" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" />
              <path d="M6 12a6 6 0 0 1 12 0z" fill="#ff6b3d" />
              <path d="M6 12a6 6 0 0 0 12 0z" fill="#fff" />
            </svg>
            DRS Fishing Platform
          </Link>
          <nav aria-label="Main">
            <NavLink to="/" end>
              Home
            </NavLink>
            <NavLink to="/locations">Locations</NavLink>
            {(user?.role === ROLES.READER || user?.role === ROLES.AUTHOR) && (
              <NavLink to="/favorites">Favorites</NavLink>
            )}
            {admin && (
              <>
                <NavLink to="/admin/role-requests">
                  Role requests{' '}
                  <span role="status" aria-live="polite" aria-atomic="true">
                    {count !== undefined && (
                      <Badge tone="header">
                        {count === null ? 'Count unavailable' : count + ' pending'}
                      </Badge>
                    )}
                    {offline && ' Live updates paused'}
                  </span>
                </NavLink>
                <NavLink to="/admin/users">Users</NavLink>
              </>
            )}
            {diagnosticsEnabled() && <NavLink to="/diagnostics">Diagnostics</NavLink>}
          </nav>
          <nav aria-label="Account" className="account-nav">
            <Account />
          </nav>
        </div>
      </header>
      {notice && (
        <div className="notice" role="status">
          <p>{NOTICES[notice]}</p>
          <Button variant="link" onClick={dismissNotice}>
            Dismiss
          </Button>
        </div>
      )}
      <main className="content" id="content" tabIndex={-1}>
        <RoleNotifications.Provider value={feed}>
          <Outlet />
        </RoleNotifications.Provider>
      </main>
    </div>
  )
}

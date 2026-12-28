import { useLanguage, PreferenceControls } from '../preferences.jsx'
import { useEffect, useMemo, useState } from 'react'
import { Link, NavLink, Outlet } from 'react-router'
import { createRoleNotifications, RoleNotifications } from '../api/roleNotifications.js'
import { ROLES, useAuth } from '../auth/AuthContext.jsx'
import { Badge, Button } from './Controls.jsx'
import { diagnosticsEnabled } from '../diagnostics.js'

const NOTICES = {
  expired: 'expired',
  rejected: 'invalidSession',
  // Another tab signed out, or was the first to notice that the session is over.
  ended_elsewhere: 'ended',
  revocation_unconfirmed: 'logoutUnknown',
}

const accounts = {
  [ROLES.READER]: 'readerProfile',
  [ROLES.AUTHOR]: 'authorProfile',
  [ROLES.ADMIN]: 'adminAccount',
}

function Account() {
  const { t } = useLanguage()

  const { status, user, logout } = useAuth()
  if (status === 'loading') return null
  if (status === 'anonymous') {
    return (
      <>
        <NavLink to="/login">{t('signIn')}</NavLink>
        <NavLink to="/register">{t('register')}</NavLink>
      </>
    )
  }
  return (
    <>
      {user && (
        <NavLink
          to="/account"
          className="account-link"
          aria-label={user.first_name + ' ' + t(accounts[user.role] ?? 'account')}
        >
          <span className="account-name">{user.first_name}</span>
          <Badge tone="header">{t(accounts[user.role] ?? 'account')}</Badge>
        </NavLink>
      )}
      <Button variant="link" onClick={logout}>
        {t('signOut')}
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
  const { t, number } = useLanguage()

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
        {t('skip')}
      </button>
      <header className="site-header">
        <div className="site-header-inner">
          <Link to="/" className="brand">
            AnglersSpot
          </Link>
          <nav aria-label={t('main')}>
            <NavLink to="/" end>
              {t('home')}
            </NavLink>
            <NavLink to="/locations">{t('locations')}</NavLink>
            {(user?.role === ROLES.READER || user?.role === ROLES.AUTHOR) && (
              <NavLink to="/favorites">{t('favorites')}</NavLink>
            )}
            {admin && (
              <>
                <NavLink to="/admin/role-requests">
                  {t('roleRequests')}{' '}
                  <span role="status" aria-live="polite" aria-atomic="true">
                    {count !== undefined && (
                      <Badge tone="header">
                        {count === null
                          ? t('noCount')
                          : t('pendingCount', { count: number(count) })}
                      </Badge>
                    )}
                    {offline && ' ' + t('paused')}
                  </span>
                </NavLink>
                <NavLink to="/admin/users">{t('users')}</NavLink>
              </>
            )}
            {diagnosticsEnabled() && <NavLink to="/diagnostics">{t('diagnostics')}</NavLink>}
          </nav>
          <PreferenceControls />
          <nav aria-label={t('account')} className="account-nav">
            <Account />
          </nav>
        </div>
      </header>
      {notice && (
        <div className="notice" role="status">
          <p>
            {t(NOTICES[notice])}
            {notice === 'revocation_unconfirmed' && ' ' + t('oldSession')}
          </p>
          <Button variant="link" onClick={dismissNotice}>
            {t('dismiss')}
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

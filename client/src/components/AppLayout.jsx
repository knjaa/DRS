import { useLanguage, PreferenceControls } from '../preferences.jsx'
import { useEffect, useMemo, useState } from 'react'
import { useLocation, Link, NavLink, Outlet } from 'react-router'
import { createRoleNotifications, RoleNotifications } from '../api/roleNotifications.js'
import { ROLES, useAuth } from '../auth/AuthContext.jsx'
import { HeaderIcon } from './HeaderIcon.jsx'
import { avatarSource } from '../api/profile.js'
import { Button } from './Controls.jsx'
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

function Avatar({ user }) {
  const [failed, setFailed] = useState(false)
  const src = avatarSource(user.avatar_url)
  return src && !failed ? (
    <img src={src} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
  ) : (
    <span aria-hidden="true">
      {[user.first_name, user.last_name]
        .map((s) => s?.[0])
        .join('')
        .toUpperCase()}
    </span>
  )
}

function Header({ admin, count, offline }) {
  const { t, number } = useLanguage()
  const { status, user, logout } = useAuth()
  const [menu, setMenu] = useState(null)

  useEffect(() => {
    if (!menu) return
    const trigger = document.querySelector('button[aria-controls="' + menu + '"]')
    function dismiss(event) {
      if (!trigger.parentElement.contains(event.target)) setMenu(null)
    }
    function escape(event) {
      if (event.key === 'Escape') {
        setMenu(null)
        trigger.focus()
      }
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
      document.removeEventListener('keydown', escape)
    }
  }, [menu])
  function toggle(id) {
    return {
      type: 'button',
      'aria-expanded': menu === id,
      'aria-controls': id,
      'aria-label': t(id),
      onClick: () => {
        setMenu(menu === id ? null : id)
      },
    }
  }
  const pending =
    count === null
      ? t('noCount')
      : count === undefined
        ? ''
        : t('pendingCount', { count: number(count) })
  return (
    <header
      className="site-header"
      onClick={(event) => {
        if (event.target.closest('a')) setMenu(null)
      }}
    >
      <Link to="/" className="brand">
        AnglersSpot
      </Link>
      <div className="navigation">
        <button className="hamburger" {...toggle('navigationMenu')}>
          <HeaderIcon name={menu === 'navigationMenu' ? 'close' : 'menu'} />
        </button>
        <nav id="navigationMenu" aria-label={t('main')}>
          <NavLink to="/" end>
            {t('home')}
          </NavLink>
          <NavLink to="/locations">{t('locations')}</NavLink>
          {(user?.role === ROLES.READER || user?.role === ROLES.AUTHOR) && (
            <NavLink to="/favorites">{t('favorites')}</NavLink>
          )}
          {admin && <NavLink to="/admin/users">{t('users')}</NavLink>}
          {diagnosticsEnabled() && <NavLink to="/diagnostics">{t('diagnostics')}</NavLink>}
          {status === 'anonymous' && (
            <>
              <NavLink to="/login">{t('signIn')}</NavLink>
              <NavLink to="/register">{t('register')}</NavLink>
            </>
          )}
        </nav>
      </div>
      <div className="utilities">
        <PreferenceControls />
        {admin && (
          <NavLink
            className="bell"
            to="/admin/role-requests"
            title={[t('roleRequests'), pending, offline && t('paused')].filter(Boolean).join(' · ')}
          >
            <HeaderIcon name="bell" />
            <span className="header-label">{t('roleRequests')}</span>
            <span role="status" aria-live="polite" aria-atomic="true">
              <span className="header-label">{pending}</span>
              {offline && <span className="header-label">{t('paused')}</span>}
              {(offline || count !== undefined) && (
                <strong aria-hidden="true">
                  {count == null ? '!' : number(count) + (offline ? '!' : '')}
                </strong>
              )}
            </span>
          </NavLink>
        )}
        {status !== 'anonymous' && status !== 'loading' && (
          <nav className="account-nav" aria-label={t('account')}>
            {user && (
              <NavLink
                className="account-link"
                to="/account"
                aria-label={user.first_name + ' ' + t(accounts[user.role] ?? 'account')}
              >
                <Avatar key={user.avatar_url} user={user} />
                <span className="header-label">
                  <span className="account-name">{user.first_name}</span>
                  <span>{t(accounts[user.role] ?? 'account')}</span>
                </span>
              </NavLink>
            )}
            <button {...toggle('accountMenu')}>
              <HeaderIcon name="down" />
            </button>
            <div id="accountMenu" hidden={menu !== 'accountMenu'}>
              {menu === 'accountMenu' && (
                <>
                  {user && <Link to="/account">{t('yourAccount')}</Link>}
                  {user?.role === ROLES.AUTHOR && (
                    <Link to="/locations/new">{t('newLocation')}</Link>
                  )}
                  {admin && (
                    <>
                      <Link to="/admin/role-requests">{t('roleRequests')}</Link>
                      <Link to="/admin/users">{t('users')}</Link>
                    </>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setMenu(null)
                      logout()
                    }}
                  >
                    {t('signOut')}
                  </button>
                </>
              )}
            </div>
          </nav>
        )}
      </div>
    </header>
  )
}
/** Header, navigation, session notices and the current page. */
export function AppLayout() {
  const { generation, user } = useAuth()
  const admin = user?.role === ROLES.ADMIN
  return <Layout key={admin ? generation + ':' + user.id : 'standard'} admin={admin} />
}

function Layout({ admin }) {
  const { pathname } = useLocation()
  const { t } = useLanguage()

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
      <Header
        key={[pathname, user?.id, user?.role].join()}
        admin={admin}
        count={count}
        offline={offline}
      />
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

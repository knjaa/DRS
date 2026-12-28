import { useLanguage } from '../preferences.jsx'
import { Link } from 'react-router'
import { useAuth } from '../auth/AuthContext.jsx'
import { Button, PageState } from './Controls.jsx'

export function SessionLoading() {
  const { t } = useLanguage()

  return <PageState kind="loading">{t('checkingSession')}</PageState>
}

/** The stored session could not be checked; it may still be valid, so nothing is discarded. */
export function SessionUnavailable() {
  const { t } = useLanguage()

  const { retry, logout } = useAuth()
  return (
    <PageState kind="error">
      <h1>{t('sessionUnavailable')}</h1>
      <p>{t('sessionHelp')}</p>
      <div className="actions">
        <Button onClick={retry}>{t('retry')}</Button>
        <Button variant="quiet" onClick={logout}>
          {t('signOut')}
        </Button>
      </div>
    </PageState>
  )
}

export function Forbidden() {
  const { t } = useLanguage()

  const { user } = useAuth()
  return (
    <section className="state">
      <h1>{t('noAccess')}</h1>
      <p>
        {user
          ? t('roleDenied', {
              role: ['reader', 'author', 'admin'].includes(user.role) ? t(user.role) : user.role,
            })
          : t('restricted')}
      </p>
      <Link className="button" to="/">
        {t('backHome')}
      </Link>
    </section>
  )
}

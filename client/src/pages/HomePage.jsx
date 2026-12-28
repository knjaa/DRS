import { useLanguage } from '../preferences.jsx'
import { Link } from 'react-router'
import { useAuth } from '../auth/AuthContext.jsx'

export function HomePage() {
  const { t } = useLanguage()

  const { status, user } = useAuth()
  return (
    <section className="hero">
      <h1>{user ? t('welcome', { name: user.first_name }) : t('headline')}</h1>
      <p>{t('intro')}</p>
      {status === 'anonymous' && (
        <div className="actions">
          <Link className="button" to="/register">
            {t('createAccount')}
          </Link>
          <Link className="button button-quiet" to="/login">
            {t('signIn')}
          </Link>
        </div>
      )}
    </section>
  )
}

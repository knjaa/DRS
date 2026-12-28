import { useLanguage } from '../preferences.jsx'
import { Link } from 'react-router'

export function NotFoundPage() {
  const { t } = useLanguage()

  return (
    <section className="state">
      <h1>{t('notFound')}</h1>
      <p>{t('wrongAddress')}</p>
      <Link className="button" to="/">
        {t('backHome')}
      </Link>
    </section>
  )
}

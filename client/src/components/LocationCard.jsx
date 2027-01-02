import { useState } from 'react'
import { Link } from 'react-router'
import { avatarSource as imageSource } from '../api/profile.js'
import { ROLES, useAuth } from '../auth/AuthContext.jsx'
import { useLanguage } from '../preferences.jsx'
import { useFavorites } from './Favorites.jsx'

export function Heart({ filled = false }) {
  return (
    <svg
      aria-hidden="true"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="2"
      strokeLinejoin="round"
    >
      <path d="M12 21 3 12C-2 5 7 0 12 6c5-6 14-1 9 6Z" />
    </svg>
  )
}

function CardFavorite({ item, onCount, loadPage }) {
  const { t } = useLanguage()
  const { result, error, notice, saving, change, reload, staleCount } = useFavorites({
    id: item.id,
    onCount,
    loadPage,
  })
  const retry = error || staleCount
  const label = retry
    ? t('checkFavorites')
    : saving
      ? t('savingFavorites')
      : !result
        ? t('checkingFavorites')
        : result.member
          ? t('removeFavorite')
          : t('addFavorite')
  return (
    <>
      <button
        type="button"
        className="card-heart"
        title={label}
        aria-label={label + ' — ' + item.name}
        disabled={saving || (!result && !error)}
        onClick={() => (retry ? reload() : change(item.id))}
      >
        {retry ? '!' : !result ? '…' : <Heart filled={result.member} />}
      </button>
      <span role="status" className={retry ? 'card-warning' : 'header-label'}>
        {t(error) || (staleCount ? t('staleCount') : t(notice))}
      </span>
    </>
  )
}

export function LocationCard({
  item,
  loadPage,
  search = '',
  imageAlt = '',
  favoritesPage,
  remove,
  busy,
}) {
  const { user } = useAuth()
  const { t, number, count, waterLabel } = useLanguage()
  const [total, setTotal] = useState(item.favorite_count)
  const [broken, setBroken] = useState(false)
  const src = imageSource(item.image_url)
  const canFavorite = user?.role === ROLES.READER || user?.role === ROLES.AUTHOR
  return (
    <article className="location-card">
      <Link
        state={favoritesPage ? { favoritesPage } : null}
        to={'/locations/' + item.id + search}
        aria-label={item.name}
        aria-describedby={'facts-' + item.id}
      >
        <div className="card-landscape">
          {src && !broken ? (
            <img
              alt={imageAlt}
              loading="lazy"
              referrerPolicy="no-referrer"
              src={src}
              onError={() => setBroken(true)}
            />
          ) : (
            <span>{t('noPhoto')}</span>
          )}
          <h3>{item.name}</h3>
        </div>
        <div className="card-facts" id={'facts-' + item.id}>
          <span title={t('average')}>
            <svg aria-hidden="true" width="24" height="24" viewBox="0 0 24 24" fill="var(--gold)">
              <path d="m12 1 3.4 7 7.6 1-5.5 5.5 1.3 7.5-6.8-3.6L5.2 22l1.3-7.5L1 9l7.6-1Z" />
            </svg>
            {item.average_rating === null ? t('unrated') : number(item.average_rating)}
          </span>
          <span>{waterLabel(item.water_type)}</span>
          <span>
            <Heart />
            <b aria-hidden="true">{number(remove ? item.favorite_count : total)}</b>
            <b className="header-label">
              {count('favorite', remove ? item.favorite_count : total)}
            </b>
          </span>
        </div>
      </Link>
      {canFavorite &&
        (remove ? (
          <button
            type="button"
            className="card-heart"
            title={t('removeFavorite')}
            disabled={busy}
            aria-label={t('remove') + ' ' + item.name + ' ' + t('fromFavorites')}
            onClick={() => remove(item.id)}
          >
            <Heart filled />
          </button>
        ) : (
          <CardFavorite item={item} onCount={setTotal} loadPage={loadPage} />
        ))}
    </article>
  )
}

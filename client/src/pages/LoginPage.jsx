import { useLanguage } from '../preferences.jsx'
import { useEffect, useState } from 'react'
import { Link, useLocation } from 'react-router'
import { describeError } from '../api/errors.js'
import { useAuth } from '../auth/AuthContext.jsx'
import { validateLogin } from '../auth/validation.js'
import { Field } from '../components/Field.jsx'
import { fieldDetails, useForm } from '../components/useForm.js'

const formatTime = (seconds) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`

const startLock = (email, seconds) => ({
  email: email.toLowerCase(),
  until: Date.now() + seconds * 1000,
  remaining: seconds,
})

export function LoginPage() {
  const { t } = useLanguage()

  const { login } = useAuth()
  const { state } = useLocation()
  // The Engine locks an e-mail address, not the browser: { email, until, remaining } or null.
  const [lock, setLock] = useState(null)

  const form = useForm({
    initial: { email: state?.registeredEmail ?? '', password: '' },
    validate: validateLogin,
    submit: login,
    explain: (error, { email }) => {
      if (error.status === 422) return { fields: fieldDetails(error) }
      if (error.status === 401) {
        form.setValue('password', '')
        return { form: 'badCredentials' }
      }
      if (error.status === 429) {
        form.setValue('password', '')
        if (error.retryAfter === null) {
          return { form: 'tooMany' }
        }
        setLock(startLock(email, error.retryAfter))
        return {}
      }
      return { form: describeError(error) }
    },
  })

  const until = lock?.until
  useEffect(() => {
    if (until === undefined) return undefined
    // From the clock, not by counting ticks: background tabs throttle timers.
    const timer = setInterval(() => {
      const remaining = Math.ceil((until - Date.now()) / 1000)
      setLock((current) => (remaining > 0 ? { ...current, remaining } : null))
    }, 500)
    return () => clearInterval(timer)
  }, [until])

  const locked = lock !== null && form.values.email.toLowerCase() === lock.email

  return (
    <section className="card">
      <h1>{t('signIn')}</h1>
      {state?.registeredEmail && (
        <p className="message message-success" role="status">
          {t('ready')}
        </p>
      )}
      {state?.from && <p className="message">{t('loginRequired')}</p>}
      <form noValidate onSubmit={form.onSubmit}>
        <Field label={t('email')} type="email" autoComplete="username" {...form.field('email')} />
        <Field
          label={t('password')}
          type="password"
          autoComplete="current-password"
          {...form.field('password')}
        />
        {form.formError && (
          <p className="message message-error" role="alert">
            {t(form.formError)}
          </p>
        )}
        {locked && (
          <div className="message message-error">
            <p role="alert">{t('locked')}</p>
            <p>
              {t('retryIn')} <strong role="timer">{formatTime(lock.remaining)}</strong>
            </p>
          </div>
        )}
        <button type="submit" className="button" disabled={form.submitting || locked}>
          {form.submitting ? t('signingIn') : t('signIn')}
        </button>
      </form>
      <p>
        {t('newHere')}{' '}
        <Link to="/register" state={state?.from ? { from: state.from } : undefined}>
          {t('createAccount')}
        </Link>
      </p>
    </section>
  )
}

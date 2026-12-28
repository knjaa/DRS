import { useLanguage } from '../preferences.jsx'
import { Link, useLocation, useNavigate } from 'react-router'
import { describeError } from '../api/errors.js'
import { api } from '../api/http.js'
import { PersonalFields } from '../components/PersonalFields.jsx'
import { validateRegistration } from '../auth/validation.js'
import { Field } from '../components/Field.jsx'
import { fieldDetails, useForm } from '../components/useForm.js'

const INITIAL = {
  first_name: '',
  last_name: '',
  email: '',
  date_of_birth: '',
  gender: '',
  country: '',
  street: '',
  street_number: '',
  password: '',
  password_repeat: '',
}

function explain(error) {
  if (error.status === 409) {
    return { fields: { email: 'registered' } }
  }
  if (error.status === 422) {
    const fields = fieldDetails(error)
    const known = Object.keys(fields).some((name) => name in INITIAL)
    return { fields, form: known ? null : 'registrationInvalid' }
  }
  return { form: describeError(error) }
}

export function RegisterPage() {
  const { t } = useLanguage()

  const navigate = useNavigate()
  const { state } = useLocation()

  const form = useForm({
    initial: INITIAL,
    validate: validateRegistration,
    submit: async ({ password_repeat: _unsent, ...registration }) => {
      const user = await api('/auth/register', { method: 'POST', body: registration, auth: false })
      navigate('/login', { replace: true, state: { ...state, registeredEmail: user.email } })
    },
    explain,
  })

  return (
    <section className="card card-wide">
      <h1>{t('createAccount')}</h1>
      <form noValidate onSubmit={form.onSubmit}>
        <PersonalFields form={form} />
        <div className="field-grid">
          <Field
            label={t('password')}
            type="password"
            autoComplete="new-password"
            hint={t('passwordHint')}
            {...form.field('password')}
          />
          <Field
            label={t('repeatPassword')}
            type="password"
            autoComplete="new-password"
            {...form.field('password_repeat')}
          />
        </div>
        {form.formError && (
          <p className="message message-error" role="alert">
            {t(form.formError)}
          </p>
        )}
        <button type="submit" className="button" disabled={form.submitting}>
          {form.submitting ? t('creatingAccount') : t('registerAction')}
        </button>
      </form>
      <p>
        {t('alreadyRegistered')}{' '}
        <Link to="/login" state={state}>
          {t('signIn')}
        </Link>
      </p>
    </section>
  )
}

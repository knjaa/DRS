import { Link, useLocation, useNavigate } from 'react-router'
import { describeError } from '../api/errors.js'
import { api } from '../api/http.js'
import { GENDERS, today, validateRegistration } from '../auth/validation.js'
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
    return { fields: { email: 'An account with this e-mail already exists.' } }
  }
  if (error.status === 422) {
    const fields = fieldDetails(error)
    const known = Object.keys(fields).some((name) => name in INITIAL)
    return { fields, form: known ? null : 'The server did not accept these details.' }
  }
  return { form: describeError(error) }
}

export function RegisterPage() {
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
      <h1>Create an account</h1>
      <form noValidate onSubmit={form.onSubmit}>
        <div className="field-grid">
          <Field label="First name" autoComplete="given-name" {...form.field('first_name')} />
          <Field label="Last name" autoComplete="family-name" {...form.field('last_name')} />
          <Field
            label="Date of birth"
            type="date"
            autoComplete="bday"
            max={today()}
            {...form.field('date_of_birth')}
          />
          <Field label="Gender" autoComplete="sex" {...form.field('gender')}>
            <option value="">Choose…</option>
            {GENDERS.map((gender) => (
              <option key={gender} value={gender}>
                {gender[0].toUpperCase() + gender.slice(1)}
              </option>
            ))}
          </Field>
          <Field label="Country" autoComplete="country-name" {...form.field('country')} />
          <div className="street">
            <Field label="Street" {...form.field('street')} />
            <Field label="Number" {...form.field('street_number')} />
          </div>
        </div>
        <Field label="E-mail" type="email" autoComplete="username" {...form.field('email')} />
        <div className="field-grid">
          <Field
            label="Password"
            type="password"
            autoComplete="new-password"
            hint="8 to 128 characters."
            {...form.field('password')}
          />
          <Field
            label="Repeat password"
            type="password"
            autoComplete="new-password"
            {...form.field('password_repeat')}
          />
        </div>
        {form.formError && (
          <p className="message message-error" role="alert">
            {form.formError}
          </p>
        )}
        <button type="submit" className="button" disabled={form.submitting}>
          {form.submitting ? 'Creating account…' : 'Create account'}
        </button>
      </form>
      <p>
        Already registered?{' '}
        <Link to="/login" state={state}>
          Sign in
        </Link>
      </p>
    </section>
  )
}

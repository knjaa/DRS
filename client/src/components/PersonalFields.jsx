import { GENDERS, today } from '../auth/validation.js'
import { Field } from './Field.jsx'
export function PersonalFields({ form }) {
  return (
    <>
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
    </>
  )
}

import { useLanguage } from '../preferences.jsx'
import { GENDERS, today } from '../auth/validation.js'
import { Field } from './Field.jsx'
export function PersonalFields({ form }) {
  const { t, option } = useLanguage()

  return (
    <>
      <div className="field-grid">
        <Field label={t('firstName')} autoComplete="given-name" {...form.field('first_name')} />
        <Field label={t('lastName')} autoComplete="family-name" {...form.field('last_name')} />
        <Field
          label={t('birthDate')}
          type="date"
          autoComplete="bday"
          max={today()}
          {...form.field('date_of_birth')}
        />
        <Field label={t('gender')} autoComplete="sex" {...form.field('gender')}>
          <option value="">{t('choose')}</option>
          {GENDERS.map((gender) => (
            <option key={gender} value={gender}>
              {option(gender)}
            </option>
          ))}
        </Field>
        <Field label={t('country')} autoComplete="country-name" {...form.field('country')} />
        <div className="street">
          <Field label={t('street')} {...form.field('street')} />
          <Field label={t('streetNumber')} {...form.field('street_number')} />
        </div>
      </div>
      <Field label={t('email')} type="email" autoComplete="username" {...form.field('email')} />
    </>
  )
}

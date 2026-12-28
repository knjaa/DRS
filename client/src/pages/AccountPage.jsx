import { useLanguage } from '../preferences.jsx'
import { useEffect, useRef, useState } from 'react'
import { avatarSource } from '../api/profile.js'
import { describeError } from '../api/errors.js'
import { ROLES, useAuth } from '../auth/AuthContext.jsx'
import { profileFields, validateProfile } from '../auth/validation.js'
import { Badge, Button } from '../components/Controls.jsx'
import { ImagePicker } from '../components/ImagePicker.jsx'
import { AuthorRequest } from '../components/AuthorRequest.jsx'
import { PersonalFields } from '../components/PersonalFields.jsx'
import { useForm } from '../components/useForm.js'

function explain(error, avatar) {
  if (error.status === 400) return { form: 'badRequest' }
  if ([404, 405, 501].includes(error.status)) return { form: 'unsupported' }
  if (error.status === 409)
    return avatar ? { form: 'avatarConflict' } : { fields: { email: 'emailConflict' } }
  if (error.status === 413) return { form: 'tooLarge' }
  if (error.status === 415) return { form: 'formatRejected' }
  if (error.status === 422) {
    const fields = {}
    for (const name of profileFields) {
      const messages = error.data?.details?.[name]
      if (Array.isArray(messages) && typeof messages[0] === 'string')
        fields[name] = { server: messages[0] }
    }
    return { fields, form: 'profileInvalid' }
  }
  if (!error.status || error.status >= 500 || error.status < 300) return { form: 'profileUnknown' }
  return { form: describeError(error) }
}

function Editor({ avatar, finish }) {
  const { t } = useLanguage()

  const { user, saveProfile } = useAuth()
  const [original] = useState(() =>
    Object.fromEntries(profileFields.map((name) => [name, user[name]])),
  )
  const [file, setFile] = useState(null)
  const pending = useRef(null)
  const heading = useRef(null)
  useEffect(() => {
    heading.current.focus()
    return () => pending.current?.abort()
  }, [])
  const form = useForm({
    initial: original,
    validate: avatar ? () => ({}) : validateProfile,
    submit: async (values) => {
      const changes = Object.fromEntries(
        profileFields
          .filter((name) => values[name] !== original[name])
          .map((name) => [name, values[name].trim()]),
      )
      if (avatar ? !file : !Object.keys(changes).length) return
      const request = new AbortController()
      pending.current = request
      try {
        const confirmed = await saveProfile(changes, file, request.signal)
        if (request.signal.aborted) return
        if (!confirmed) throw new Error('Unconfirmed update')
        finish(avatar ? 'avatarSaved' : 'profileSaved')
      } finally {
        pending.current = null
      }
    },
    explain: (error) => explain(error, avatar),
  })
  const changed = avatar
    ? !!file
    : profileFields.some((name) => form.values[name] !== original[name])
  return (
    <form className="profile-editor" noValidate onSubmit={form.onSubmit}>
      <h2 tabIndex={-1} ref={heading}>
        {avatar ? t('changeAvatar') : t('editDetails')}
      </h2>
      <p className="field-hint">{t('saveHelp')}</p>
      <fieldset disabled={form.submitting}>
        {avatar ? (
          <ImagePicker label={t('newAvatar')} required onChange={setFile} />
        ) : (
          <PersonalFields form={form} />
        )}
      </fieldset>
      {form.formError && (
        <p role="alert" className="message message-error">
          {t(form.formError)}
        </p>
      )}
      <div className="actions">
        <Button type="submit" disabled={!changed || form.submitting}>
          {avatar ? t('upload') : t('save')}
        </Button>
        <Button
          variant="quiet"
          onClick={() => {
            pending.current?.abort()
            finish(form.submitting ? 'stopped' : '')
          }}
        >
          {form.submitting ? t('stop') : t('cancel')}
        </Button>
      </div>
      {form.submitting && <p role="status">{avatar ? t('uploading') : t('saving')}</p>}
    </form>
  )
}

function Portrait({ user, src }) {
  const { t } = useLanguage()

  const [failed, setFailed] = useState(false)
  return src && !failed ? (
    <img
      className="portrait"
      alt={t('avatar')}
      src={src}
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  ) : (
    <span className="portrait" aria-hidden="true">
      {user.first_name?.[0]}
      {user.last_name?.[0]}
    </span>
  )
}

function Profile({ user, canEdit }) {
  const { t, date } = useLanguage()

  const [mode, setMode] = useState(null)
  const [notice, setNotice] = useState('')
  const trigger = useRef(null)
  const src = avatarSource(user.avatar_url)
  function open(event, next) {
    trigger.current = event.currentTarget
    setNotice('')
    setMode(next)
  }
  useEffect(() => {
    if (!mode) trigger.current?.focus()
  }, [mode])
  return (
    <section className="card card-wide profile">
      <h1>{t('yourAccount')}</h1>
      <div className="profile-heading">
        <Portrait user={user} src={src} key={src} />
        <div>
          <h2>
            {user.first_name} {user.last_name}
          </h2>
          <Badge>{t(user.role)}</Badge>
        </div>
      </div>
      {notice && (
        <p role="status" className="message">
          {t(notice)}
        </p>
      )}
      {!mode && (
        <dl className="facts">
          <dt>{t('email')}</dt>
          <dd>{user.email}</dd>
          <dt>{t('birthDate')}</dt>
          <dd>{date(user.date_of_birth)}</dd>
          <dt>{t('gender')}</dt>
          <dd>{t(user.gender)}</dd>
          <dt>{t('country')}</dt>
          <dd>{user.country}</dd>
          <dt>{t('street')}</dt>
          <dd>
            {user.street} {user.street_number}
          </dd>
          <dt>{t('memberSince')}</dt>
          <dd>{date(user.created_at)}</dd>
        </dl>
      )}
      {canEdit && (
        <div hidden={!!mode}>
          <div className="actions">
            <Button onClick={(e) => open(e, 'details')}>{t('editProfile')}</Button>
            <Button variant="quiet" onClick={(e) => open(e, 'avatar')}>
              {t('changePicture')}
            </Button>
          </div>
        </div>
      )}
      {user.role === ROLES.READER && (
        <div hidden={!!mode}>
          <AuthorRequest />
        </div>
      )}
      {canEdit && mode && (
        <Editor
          avatar={mode === 'avatar'}
          finish={(message) => {
            setNotice(message)
            setMode(null)
          }}
        />
      )}
    </section>
  )
}

export function AccountPage() {
  const { user, hasRole, generation } = useAuth()
  return (
    <Profile
      key={generation + ':' + user.id + ':' + user.role}
      user={user}
      canEdit={hasRole(ROLES.READER, ROLES.AUTHOR)}
    />
  )
}

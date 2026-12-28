import { useLanguage } from '../preferences.jsx'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import {
  deleteLocation,
  difficulties,
  locationChanges,
  locationFields,
  saveLocation,
} from '../api/locations.js'
import { avatarSource } from '../api/profile.js'
import { ROLES, useAuth } from '../auth/AuthContext.jsx'
import { Button, ConfirmDialog, PageState } from '../components/Controls.jsx'
import { Field } from '../components/Field.jsx'
import { ImagePicker } from '../components/ImagePicker.jsx'

function message(status) {
  switch (status) {
    case 400:
    case 422:
      return 'locationRejected'
    case 401:
      return 'signInAgain'
    case 403:
      return 'locationDenied'
    case 404:
    case 405:
    case 501:
      return 'operationUnavailable'
    case 409:
      return 'locationConflict'
    case 413:
      return 'photoTooLarge'
    case 415:
      return 'validPhoto'
    default:
      return 'locationUnknown'
  }
}

function Editor({ item, submit, cancel, busy, locked, error }) {
  const { t, option } = useLanguage()

  const [file, setFile] = useState(null)
  const [errors, setErrors] = useState({})
  const heading = useRef(null)
  const current = avatarSource(item?.image_url)
  useEffect(() => {
    heading.current.focus()
  }, [])
  function send(event) {
    event.preventDefault()
    const form = event.currentTarget
    if (busy || locked) return
    const { changes, errors: issues } = locationChanges(new FormData(form), item, file)
    const picker = form.elements.namedItem('image')
    if (picker.validity.customError) issues.image = 'validPhoto'
    if (Object.keys(issues).length) {
      setErrors(issues)
      form.elements.namedItem(Object.keys(issues)[0]).focus()
      return
    }
    if (!file && !Object.keys(changes).length) {
      setErrors({ form: 'noChanges' })
      return
    }
    setErrors({})
    submit(changes, file)
  }
  function field(name, props = {}) {
    const value = item?.[name]
    return (
      <Field
        label={t(locationFields[name])}
        name={name}
        defaultValue={Array.isArray(value) ? value.join('\n') : (value ?? '')}
        required={name !== 'tags' && (!item || value !== null)}
        error={errors[name]}
        {...props}
      />
    )
  }
  return (
    <form className="card card-wide location-editor" noValidate onSubmit={send}>
      <h1 ref={heading} tabIndex={-1}>
        {item ? t('editLocation') : t('newLocation')}
      </h1>
      <p>{item ? t('editHelp') : t('requiredExceptTags')}</p>
      <fieldset disabled={busy || locked}>
        <legend>{t('location')}</legend>
        {field('name')}
        <div className="field-grid">
          {field('latitude', { inputMode: 'decimal', hint: t('latHint') })}
          {field('longitude', { inputMode: 'decimal', hint: t('lonHint') })}
          {field('water_type')}
          {field('difficulty', {
            children: (
              <>
                <option value="">{t('chooseLevel')}</option>
                {difficulties.map((level) => (
                  <option key={level} value={level}>
                    {option(level)}
                  </option>
                ))}
              </>
            ),
          })}
        </div>
        {field('target_fish', { multiline: true, rows: 3, hint: t('speciesHint') })}
      </fieldset>
      <fieldset disabled={busy || locked}>
        <legend>{t('plan')}</legend>
        <div className="field-grid">
          {field('season')}
          {field('time_of_day')}
          {field('trip_duration')}
          {field('recommended_anglers', { inputMode: 'numeric' })}
        </div>
        {field('equipment', { multiline: true, rows: 3 })}
        {field('technique_steps', { multiline: true, rows: 4 })}
        {field('tags', { multiline: true, rows: 2, hint: t('tagsHint') })}
        {current && !file && <img src={current} alt={t('currentLocation')} />}
        <ImagePicker
          required={!item}
          validationError={errors.image}
          label={item ? t('replacement') : t('locationImage')}
          onChange={(selected) => {
            setFile(selected)
            setErrors((prev) => ({ ...prev, image: null }))
          }}
        />
      </fieldset>
      {errors.form && (
        <p role="alert" className="message message-error">
          {t(errors.form)}
        </p>
      )}
      {Object.keys(errors).some((k) => errors[k] && k !== 'form' && k !== 'image') && (
        <p role="alert" className="message message-error">
          {t('checkFields')}
        </p>
      )}
      {busy && <PageState kind="loading">{t('savingLocation')}</PageState>}
      {error && <PageState kind="error">{t(error)}</PageState>}
      <div className="actions">
        <Button type="submit" disabled={busy || locked}>
          {item ? t('save') : t('publish')}
        </Button>
        {item ? (
          <Button variant="quiet" disabled={busy} onClick={cancel}>
            {t('cancel')}
          </Button>
        ) : (
          !busy && (
            <Link className="button button-quiet" to="/locations">
              {t('cancel')}
            </Link>
          )
        )}
      </div>
    </form>
  )
}

// Mounted only for the current author and keyed by session at the route boundary.
export function LocationManager({ initial, children }) {
  const { t } = useLanguage()

  const { user, isSessionCurrent, refreshUser } = useAuth()
  const [item, setItem] = useState(initial)
  const [editing, setEditing] = useState(!initial)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(null)
  const [notice, setNotice] = useState('')
  const confirmation = useRef(null)
  useEffect(() => {
    if (notice) confirmation.current?.focus()
  }, [notice])
  const active = useRef(null)
  useEffect(() => () => active.current?.abort(), [])
  const locked = !!failure && ![400, 413, 415, 422].includes(failure.status)
  async function write(deleting, changes, file) {
    if (
      active.current ||
      locked ||
      user?.role !== ROLES.AUTHOR ||
      (item && item.author_id !== user.id)
    )
      return
    if (!isSessionCurrent()) {
      setFailure({ message: 'sessionChanged' })
      return
    }
    const controller = new AbortController()
    active.current = controller
    const live = () => !controller.signal.aborted && isSessionCurrent()
    setBusy(true)
    setFailure(null)
    setNotice('')
    try {
      const result = deleting
        ? await deleteLocation(user.id, item, controller.signal)
        : await saveLocation(user.id, item, changes, file, controller.signal)
      if (!live()) return
      setItem(deleting ? null : result)
      setEditing(false)
      setNotice(deleting ? 'locationDeleted' : initial ? 'locationUpdated' : 'locationPublished')
    } catch (err) {
      if (!live()) return
      setFailure({ status: err.status, message: message(err.status) })
      if (err.status === 403) void refreshUser()
    } finally {
      active.current = null
      if (live()) setBusy(false)
    }
  }
  if (editing)
    return (
      <Editor
        item={item}
        busy={busy}
        locked={locked}
        error={failure?.message}
        submit={(changes, file) => write(false, changes, file)}
        cancel={() => {
          setEditing(false)
          if (!locked) setFailure(null)
        }}
      />
    )
  const success = notice && (
    <p className="message message-success" role="status" ref={confirmation} tabIndex={-1}>
      {t(notice)}
    </p>
  )
  if (!item || !initial)
    return (
      <section className="card card-wide">
        {success}
        {item && (
          <Link to={'/locations/' + item.id}>
            {t('view')} {item.name}
          </Link>
        )}
      </section>
    )
  return children(
    item,
    <>
      {success}
      {failure && <PageState kind="error">{t(failure.message)}</PageState>}
      {busy && <PageState kind="loading">{t('deletingLocation')}</PageState>}
      <div className="actions">
        <Button
          disabled={busy || locked}
          onClick={() => {
            setNotice('')
            setFailure(null)
            setEditing(true)
          }}
        >
          {t('editLocation')}
        </Button>
        <ConfirmDialog
          disabled={busy || locked}
          trigger={t('deleteLocation')}
          title={t('deleteLocationId') + item.id + '?'}
          confirmLabel={t('confirmDelete')}
          onConfirm={() => write(true)}
        >
          {t('deleteForever')}{' '}
          <strong>
            <bdi>{item.name}</bdi>
          </strong>{' '}
          {t('deleteRelated')}
        </ConfirmDialog>
      </div>
    </>,
  )
}

export function NewLocationPage() {
  const { user, generation } = useAuth()
  return <LocationManager key={generation + ':' + user.id} />
}

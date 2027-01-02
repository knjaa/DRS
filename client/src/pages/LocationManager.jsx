import { CoordinatePicker } from '../components/CoordinatePicker.jsx'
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

const sectionIcons = {
  basicInfo: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 11v6m0-10v.5',
  mapLocation: 'M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0ZM15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  conditions: 'M6 10Q14 4 23 12 14 20 6 14L1 17l1-5-1-5ZM17 11v.4M14 8q-3 4 0 8',
  fishingGuide: 'M12 6Q7 2 1 5v14q6-3 11 1 5-4 11-1V5q-6-3-11 1v14',
}

function EditorSection({ title, children }) {
  const { t } = useLanguage()
  return (
    <fieldset className="editor-section">
      <legend>
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          width="27"
          height="27"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d={sectionIcons[title]} />
        </svg>
        {t(title)}
      </legend>
      {children}
    </fieldset>
  )
}

function BadgeField({ name, initial, error }) {
  const { t } = useLanguage()
  const input = useRef(null)
  const [entries, setEntries] = useState(initial ?? [])
  const [draft, setDraft] = useState('')
  const required = name === 'target_fish'
  const label = t(locationFields[name])
  function add() {
    const next = draft
      .split('\n')
      .map((value) => value.trim())
      .filter(Boolean)
    if (next.length) setEntries([...entries, ...next])
    setDraft('')
  }
  return (
    <div className="field badge-field">
      <label htmlFor={name}>{label}</label>
      <div className="badge-input">
        {entries.map((entry, index) => (
          <button
            key={index}
            type="button"
            aria-label={t('remove') + ' ' + entry}
            onClick={() => {
              setEntries(entries.filter((_, i) => i !== index))
              input.current.focus()
            }}
          >
            {entry}
            <span aria-hidden="true">×</span>
          </button>
        ))}
        <textarea
          ref={input}
          id={name}
          rows={1}
          name={name}
          value={draft}
          required={required && !entries.length}
          aria-invalid={!!error}
          aria-describedby={name + '-hint'}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              add()
            }
          }}
        />
        {draft.trim() && (
          <button
            type="button"
            aria-label={t('addEntry') + ' ' + label}
            onClick={() => {
              add()
              input.current.focus()
            }}
          >
            +
          </button>
        )}
      </div>
      <input type="hidden" name={name + '-entries'} value={entries.join('\n')} />
      <p id={name + '-hint'} className={error ? 'field-error' : 'field-hint'}>
        {t(error || (required ? 'speciesHint' : 'tagsHint'))}
      </p>
    </div>
  )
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
    const data = new FormData(form)
    for (const name of ['target_fish', 'tags']) {
      data.set(name, [data.get(name + '-entries'), data.get(name)].filter(Boolean).join('\n'))
    }
    const { changes, errors: issues } = locationChanges(data, item, file)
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
        defaultValue={value ?? ''}
        required={name !== 'tags' && (!item || value !== null)}
        error={errors[name]}
        {...props}
      />
    )
  }
  return (
    <form className="location-editor" noValidate onSubmit={send}>
      <h1 ref={heading} tabIndex={-1}>
        {item ? t('editLocation') : t('newLocation')}
      </h1>
      <p>{item ? t('editHelp') : t('requiredExceptTags')}</p>
      <fieldset disabled={busy || locked}>
        <EditorSection title="basicInfo">
          <div className="editor-basic">
            <div>
              {field('name')}
              {field('water_type')}
            </div>
            <div className="editor-photo">
              <ImagePicker
                required={!item}
                validationError={errors.image}
                label={item ? t('replacement') : t('locationImage')}
                onChange={(selected) => {
                  setFile(selected)
                  setErrors((prev) => ({ ...prev, image: null }))
                }}
              >
                {current && (
                  <img src={current} alt={t('currentLocation')} referrerPolicy="no-referrer" />
                )}
              </ImagePicker>
            </div>
          </div>
        </EditorSection>
        <EditorSection title="mapLocation">
          <CoordinatePicker item={item} errors={errors} />
        </EditorSection>
        <EditorSection title="conditions">
          <BadgeField name="target_fish" initial={item?.target_fish} error={errors.target_fish} />
          <div className="editor-conditions">
            {field('season')}
            {field('time_of_day')}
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
            {field('trip_duration')}
            {field('recommended_anglers', { inputMode: 'numeric' })}
          </div>
        </EditorSection>
        <EditorSection title="fishingGuide">
          <div className="editor-pair">
            {field('equipment', { multiline: true, rows: 3 })}
            {field('technique_steps', { multiline: true, rows: 3 })}
          </div>
          <BadgeField name="tags" initial={item?.tags} error={errors.tags} />
        </EditorSection>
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
        <Button type="submit" disabled={busy || locked}>
          {item ? t('save') : t('publish')}
        </Button>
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
          title={t('deleteLocationTitle')}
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

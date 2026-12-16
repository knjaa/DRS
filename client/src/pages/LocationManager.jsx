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
      return 'The server rejected the location data. Check the fields and image.'
    case 401:
      return 'Sign in again to continue.'
    case 403:
      return 'You do not have permission to manage this location.'
    case 404:
    case 405:
    case 501:
      return 'The location or this operation is unavailable on this server.'
    case 409:
      return 'The location changed. Reload before continuing.'
    case 413:
      return 'The image is too large. Choose a file up to 5 MiB.'
    case 415:
      return 'Choose a valid JPEG, PNG or WebP image.'
    default:
      return 'Change not confirmed. Check the locations list before trying again.'
  }
}

function Editor({ item, submit, cancel, busy, locked, error }) {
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
    if (picker.validity.customError) issues.image = picker.validationMessage
    if (Object.keys(issues).length) {
      setErrors(issues)
      form.elements.namedItem(Object.keys(issues)[0]).focus()
      return
    }
    if (!file && !Object.keys(changes).length) {
      setErrors({ form: 'Change at least one field or select a replacement image.' })
      return
    }
    setErrors({})
    submit(changes, file)
  }
  function field(name, props = {}) {
    const value = item?.[name]
    return (
      <Field
        label={locationFields[name]}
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
        {item ? 'Edit location' : 'Add fishing location'}
      </h1>
      <p>
        {item
          ? 'Change the fields you want to update. Unchanged fields keep their existing values.'
          : 'All fields except tags are required.'}
      </p>
      <fieldset disabled={busy || locked}>
        <legend>Location</legend>
        {field('name')}
        <div className="field-grid">
          {field('latitude', { inputMode: 'decimal', hint: '−90 to 90' })}
          {field('longitude', { inputMode: 'decimal', hint: '−180 to 180' })}
          {field('water_type')}
          {field('difficulty', {
            children: (
              <>
                <option value="">Choose a level</option>
                {difficulties.map((level) => (
                  <option key={level} value={level}>
                    {level[0].toUpperCase() + level.slice(1)}
                  </option>
                ))}
              </>
            ),
          })}
        </div>
        {field('target_fish', { multiline: true, rows: 3, hint: 'One species per line.' })}
      </fieldset>
      <fieldset disabled={busy || locked}>
        <legend>Plan the trip</legend>
        <div className="field-grid">
          {field('season')}
          {field('time_of_day')}
          {field('trip_duration')}
          {field('recommended_anglers', { inputMode: 'numeric' })}
        </div>
        {field('equipment', { multiline: true, rows: 3 })}
        {field('technique_steps', { multiline: true, rows: 4 })}
        {field('tags', { multiline: true, rows: 2, hint: 'Optional. One tag per line.' })}
        {current && !file && <img src={current} alt="Current location" />}
        <ImagePicker
          required={!item}
          validationError={errors.image}
          label={item ? 'Replacement image (optional)' : 'Location image'}
          onChange={(selected) => {
            setFile(selected)
            setErrors((prev) => ({ ...prev, image: null }))
          }}
        />
      </fieldset>
      {errors.form && (
        <p role="alert" className="message message-error">
          {errors.form}
        </p>
      )}
      {Object.keys(errors).some((k) => errors[k] && k !== 'form' && k !== 'image') && (
        <p role="alert" className="message message-error">
          Check the highlighted fields.
        </p>
      )}
      {busy && <PageState kind="loading">Saving location…</PageState>}
      {error && <PageState kind="error">{error}</PageState>}
      <div className="actions">
        <Button type="submit" disabled={busy || locked}>
          {item ? 'Save changes' : 'Publish location'}
        </Button>
        {item ? (
          <Button variant="quiet" disabled={busy} onClick={cancel}>
            Cancel
          </Button>
        ) : (
          !busy && (
            <Link className="button button-quiet" to="/locations">
              Cancel
            </Link>
          )
        )}
      </div>
    </form>
  )
}

// Mounted only for the current author and keyed by session at the route boundary.
export function LocationManager({ initial, children }) {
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
      setFailure({ message: 'Session changed. Reload the page.' })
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
      setNotice(
        deleting ? 'Location deleted.' : initial ? 'Location updated.' : 'Location published.',
      )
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
      {notice}
    </p>
  )
  if (!item || !initial)
    return (
      <section className="card card-wide">
        {success}
        {item && <Link to={'/locations/' + item.id}>View {item.name}</Link>}
      </section>
    )
  return children(
    item,
    <>
      {success}
      {failure && <PageState kind="error">{failure.message}</PageState>}
      {busy && <PageState kind="loading">Deleting location…</PageState>}
      <div className="actions">
        <Button
          disabled={busy || locked}
          onClick={() => {
            setNotice('')
            setFailure(null)
            setEditing(true)
          }}
        >
          Edit location
        </Button>
        <ConfirmDialog
          disabled={busy || locked}
          trigger="Delete location"
          title={'Delete location #' + item.id + '?'}
          confirmLabel="Confirm deletion"
          onConfirm={() => write(true)}
        >
          Permanently delete{' '}
          <strong>
            <bdi>{item.name}</bdi>
          </strong>{' '}
          and its related records, including catches? This cannot be undone.
        </ConfirmDialog>
      </div>
    </>,
  )
}

export function NewLocationPage() {
  const { user, generation } = useAuth()
  return <LocationManager key={generation + ':' + user.id} />
}

import { useLanguage } from '../preferences.jsx'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ROLES, useAuth } from '../auth/AuthContext.jsx'
import { pageSize } from '../api/adminValidation.js'
import { commentErrors, createComment, listComments } from '../api/comments.js'
import { avatarSource as imageSource } from '../api/profile.js'
import { Button, PageState, Pagination } from './Controls.jsx'
import { Field } from './Field.jsx'
import { ImagePicker } from './ImagePicker.jsx'

function Comment({ row }) {
  const { t, dateTime } = useLanguage()

  const [broken, setBroken] = useState(false)
  const src = imageSource(row.image_url)
  return (
    <article className="location-comment" aria-labelledby={'comment-' + row.id}>
      <h3 id={'comment-' + row.id} dir="auto">
        {row.title}
      </h3>
      <p className="comment-meta">
        {t('userNumber')}
        {row.user_id} · <time dateTime={row.created_at}>{dateTime(row.created_at)}</time>
      </p>
      <p className="comment-text" dir="auto">
        {row.text}
      </p>
      {row.image_url &&
        (src && !broken ? (
          <img
            src={src}
            alt={t('catchBy') + row.user_id}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setBroken(true)}
          />
        ) : (
          <p>{t('noCommentImage')}</p>
        ))}
    </article>
  )
}

function failure(status, sending) {
  if ([404, 405, 501].includes(status)) return 'commentsUnavailable'
  if (!sending) return 'commentLoadFailed'
  if (status === 403) return 'commentsDenied'
  if (status === 413) return 'chooseSmaller'
  if (status === 415) return 'imageType'
  if ([400, 422].includes(status)) return 'commentInvalid'
  return 'commentUnconfirmed'
}

function CommentForm({ locationId, onPosted, onDraft, onCancel }) {
  const { t } = useLanguage()

  const { user, refreshUser, isSessionCurrent } = useAuth()
  const [file, setFile] = useState(null)
  const [errors, setErrors] = useState({})
  const [busy, setBusy] = useState(false)
  const [locked, setLocked] = useState(false)
  const active = useRef(null)
  useEffect(() => () => active.current?.abort(), [])

  async function submit(event) {
    event.preventDefault()
    if (active.current || locked) return
    onDraft()
    const fields = event.currentTarget.elements
    const title = fields.namedItem('title').value
    const text = fields.namedItem('text').value
    const errors = commentErrors(title, text)
    const image = fields.namedItem('image')
    if (image.validity.customError) errors.image = image.validationMessage
    setErrors(errors)
    const first = Object.keys(errors)[0]
    if (first) {
      fields.namedItem(first).focus()
      return
    }
    if (!isSessionCurrent()) {
      setErrors({ form: 'locationSession' })
      setLocked(true)
      return
    }
    const controller = new AbortController()
    active.current = controller
    const current = () => !controller.signal.aborted && isSessionCurrent()
    setBusy(true)
    try {
      await createComment(locationId, user.id, title, text, file, controller.signal)
      if (current()) onPosted()
    } catch (err) {
      if (!current()) return
      setErrors({ form: failure(err.status, true) })
      setLocked(![400, 413, 415, 422].includes(err.status))
      if (err.status === 403) void refreshUser()
    } finally {
      active.current = null
      if (current()) setBusy(false)
    }
  }

  return (
    <form
      className="comment-form"
      aria-label={t('addComment')}
      onSubmit={submit}
      onChange={onDraft}
      noValidate
    >
      <fieldset disabled={busy || locked}>
        <legend>{t('addComment')}</legend>
        <Field label={t('title')} name="title" hint={t('titleHint')} error={errors.title} />
        <Field label={t('comment')} name="text" multiline rows={4} error={errors.text} />
        <ImagePicker label={t('catchPhoto')} onChange={setFile} />
      </fieldset>
      {(errors.title || errors.text) && (
        <p className="field-error" role="alert">
          {t('checkFields')}
        </p>
      )}
      {errors.form && (
        <p className="message message-error" role="alert">
          {t(errors.form)}
        </p>
      )}
      <div className="actions">
        <Button type="submit" disabled={busy || locked}>
          {t('postComment')}
        </Button>
        <Button variant="quiet" disabled={busy || locked} onClick={onCancel}>
          {t('cancel')}
        </Button>
      </div>
      {busy && <p role="status">{t('posting')}</p>}
    </form>
  )
}

function CommentList({ locationId, page, changePage }) {
  const { t, count: quantity } = useLanguage()

  const [data, setData] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => {
    const controller = new AbortController()
    async function load() {
      try {
        const result = await listComments(locationId, page, controller.signal)
        if (controller.signal.aborted) return
        const last = Math.max(1, Math.ceil(result.total / pageSize))
        if (page > last) changePage(last)
        else setData(result)
      } catch (err) {
        if (!controller.signal.aborted) setError(failure(err.status, false))
      }
    }
    load()
    return () => controller.abort()
  }, [locationId, page, changePage])
  if (error)
    return (
      <div>
        <p className="message message-error" role="status">
          {t(error)}
        </p>
        <Button variant="quiet" onClick={() => changePage(page)}>
          {t('reloadComments')}
        </Button>
      </div>
    )
  if (!data) return <PageState kind="loading">{t('loadingComments')}</PageState>
  if (!data.total) return <PageState kind="empty">{t('noComments')}</PageState>
  return (
    <>
      <p role="status">
        {quantity('comment', data.total)} {t('commentsOrder')}
      </p>
      {data.items.map((row) => (
        <Comment key={row.id} row={row} />
      ))}
      <Pagination page={page} pageSize={pageSize} total={data.total} onPageChange={changePage} />
    </>
  )
}

export function LocationComments({ locationId }) {
  const { t } = useLanguage()

  const { user } = useAuth()
  const [expanded, setExpanded] = useState(false)
  const trigger = useRef(null)
  const editor = useRef(null)
  useEffect(() => {
    if (expanded) editor.current?.querySelector('input[name="title"]')?.focus()
  }, [expanded])
  const [posted, setPosted] = useState(false)
  const [formKey, setFormKey] = useState(0)
  const [query, setQuery] = useState({ page: 1, revision: 0 })
  const heading = useRef(null)
  const canPost = user?.role === ROLES.READER || user?.role === ROLES.AUTHOR
  const changePage = useCallback((page) => {
    heading.current?.focus()
    setQuery((previous) => ({ page, revision: previous.revision + 1 }))
  }, [])
  return (
    <section className="location-comments" aria-labelledby="comments-heading">
      <div className="comment-heading">
        <h2 id="comments-heading">{t('comments')}</h2>
        {canPost && (
          <Button
            buttonRef={trigger}
            aria-expanded={expanded}
            aria-controls="comment-editor"
            hidden={expanded}
            onClick={() => setExpanded(true)}
          >
            <span aria-hidden="true">+ </span>
            {t('addComment')}
          </Button>
        )}
      </div>
      <div ref={editor} id="comment-editor">
        {canPost && expanded && (
          <CommentForm
            onCancel={() => {
              setExpanded(false)
              setPosted(false)
              requestAnimationFrame(() => trigger.current?.focus())
            }}
            key={formKey}
            locationId={locationId}
            onDraft={() => setPosted(false)}
            onPosted={() => {
              setPosted(true)
              setFormKey((key) => key + 1)
              changePage(1)
            }}
          />
        )}
      </div>
      <div ref={heading} tabIndex={-1} role="region" aria-label={t('locationComments')}>
        {posted && (
          <p role="status" className="message message-success">
            {t('commentPosted')}
          </p>
        )}
        <CommentList
          key={query.revision}
          locationId={locationId}
          page={query.page}
          changePage={changePage}
        />
      </div>
    </section>
  )
}

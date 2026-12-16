import { useCallback, useEffect, useRef, useState } from 'react'
import { ROLES, useAuth } from '../auth/AuthContext.jsx'
import { pageSize } from '../api/adminValidation.js'
import { commentErrors, createComment, listComments } from '../api/comments.js'
import { avatarSource as imageSource } from '../api/profile.js'
import { Button, PageState, Pagination } from './Controls.jsx'
import { Field } from './Field.jsx'
import { ImagePicker } from './ImagePicker.jsx'

function Comment({ row }) {
  const [broken, setBroken] = useState(false)
  const src = imageSource(row.image_url)
  return (
    <article className="location-comment" aria-labelledby={'comment-' + row.id}>
      <h3 id={'comment-' + row.id} dir="auto">
        {row.title}
      </h3>
      <p className="comment-meta">
        User #{row.user_id} ·{' '}
        <time dateTime={row.created_at}>{new Date(row.created_at).toLocaleString()}</time>
      </p>
      <p className="comment-text" dir="auto">
        {row.text}
      </p>
      {row.image_url &&
        (src && !broken ? (
          <img
            src={src}
            alt={'Catch shared by user #' + row.user_id}
            loading="lazy"
            onError={() => setBroken(true)}
          />
        ) : (
          <p>Comment image unavailable.</p>
        ))}
    </article>
  )
}

function failure(status, sending) {
  if ([404, 405, 501].includes(status))
    return 'Comments are unavailable for this location or server.'
  if (!sending) return 'Could not load comments.'
  if (status === 403) return 'You do not have permission to post a comment.'
  if (status === 413) return 'Choose an image up to 5 MiB.'
  if (status === 415) return 'Choose a JPEG, PNG or WebP image.'
  if ([400, 422].includes(status)) return 'Check the title, comment and optional image.'
  return 'Post not confirmed. Reload the location and check the comments before posting again.'
}

function CommentForm({ locationId, onPosted, onDraft }) {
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
      setErrors({ form: 'Session changed. Reload the location.' })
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
      aria-label="Add a comment"
      onSubmit={submit}
      onChange={onDraft}
      noValidate
    >
      <fieldset disabled={busy || locked}>
        <legend>Add a comment</legend>
        <Field label="Title" name="title" hint="Up to 200 characters." error={errors.title} />
        <Field label="Comment" name="text" multiline rows={4} error={errors.text} />
        <ImagePicker label="Catch image (optional)" onChange={setFile} />
      </fieldset>
      {(errors.title || errors.text) && (
        <p className="field-error" role="alert">
          Check the highlighted fields.
        </p>
      )}
      {errors.form && (
        <p className="message message-error" role="alert">
          {errors.form}
        </p>
      )}
      <Button type="submit" disabled={busy || locked}>
        Post comment
      </Button>
      {busy && <p role="status">Posting comment…</p>}
    </form>
  )
}

function CommentList({ locationId, page, changePage }) {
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
          {error}
        </p>
        <Button variant="quiet" onClick={() => changePage(page)}>
          Reload comments
        </Button>
      </div>
    )
  if (!data) return <PageState kind="loading">Loading comments…</PageState>
  if (!data.total) return <PageState kind="empty">No comments yet.</PageState>
  return (
    <>
      <p role="status">
        {data.total === 1 ? '1 comment' : data.total + ' comments'} · Newest first
      </p>
      {data.items.map((row) => (
        <Comment key={row.id} row={row} />
      ))}
      <Pagination page={page} pageSize={pageSize} total={data.total} onPageChange={changePage} />
    </>
  )
}

export function LocationComments({ locationId }) {
  const { user } = useAuth()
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
      <h2 id="comments-heading">Comments</h2>
      {canPost && (
        <CommentForm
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
      <div ref={heading} tabIndex={-1} role="region" aria-label="Location comments">
        {posted && (
          <p role="status" className="message message-success">
            Comment posted.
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

import { useLanguage } from '../preferences.jsx'
import { useEffect, useId, useRef, useState } from 'react'
import { Button } from './Controls.jsx'

const formats = ['image/jpeg', 'image/png', 'image/webp']
const maxBytes = 5 * 1024 * 1024

// Client checks give immediate feedback. The Engine validates the actual file bytes.
export function ImagePicker({
  label,
  onChange,
  required = false,
  name = 'image',
  validationError,
  children,
}) {
  const { t } = useLanguage()

  const id = useId()
  const input = useRef(null)

  const [dragging, setDragging] = useState(false)
  useEffect(() => {
    function guard(event) {
      if (Array.from(event.dataTransfer.types).includes('Files')) event.preventDefault()
      if (event.type === 'drop') setDragging(false)
    }
    window.addEventListener('dragover', guard)
    window.addEventListener('drop', guard)
    return () => {
      window.removeEventListener('dragover', guard)
      window.removeEventListener('drop', guard)
    }
  }, [])
  const [preview, setPreview] = useState(null)
  const [error, setError] = useState('')
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview)
    },
    [preview],
  )

  useEffect(() => {
    input.current.setCustomValidity(t(error))
  }, [error, t])
  function select(file, multiple = false) {
    const message = multiple
      ? 'onePhoto'
      : !file
        ? ''
        : !formats.includes(file.type)
          ? 'imageType'
          : !file.size || file.size > maxBytes
            ? 'imageSize'
            : ''
    if (message || !file) input.current.value = ''
    input.current.setCustomValidity(t(message))
    setError(message)
    const selected = message ? null : file
    setPreview(selected ? URL.createObjectURL(selected) : null)
    onChange(selected)
  }
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div
        className={
          'photo-drop' + (dragging ? ' dragging' : '') + (preview || children ? ' has-photo' : '')
        }
        onDragOver={(event) => {
          event.preventDefault()
          if (
            !input.current.matches(':disabled') &&
            Array.from(event.dataTransfer.types).includes('Files')
          )
            setDragging(true)
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setDragging(false)
        }}
        onDrop={(event) => {
          event.preventDefault()
          setDragging(false)
          const files = event.dataTransfer.files
          if (input.current.matches(':disabled') || !files.length) return
          if (files.length === 1 && typeof FileList !== 'undefined' && files instanceof FileList)
            input.current.files = files
          select(files[0], files.length > 1)
        }}
      >
        {preview ? <img src={preview} alt={t('preview', { label })} /> : children}
        <div className="photo-actions">
          <div className="file-choice">
            <svg
              viewBox="0 0 24 24"
              width="24"
              height="24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M12 16V3m-5 5 5-5 5 5M4 15v4q0 2 2 2h12q2 0 2-2v-4" />
            </svg>
            <span aria-hidden="true">{t(preview || children ? 'replacePhoto' : 'dropPhoto')}</span>
            <input
              ref={input}
              id={id}
              type="file"
              name={name}
              required={required}
              accept={formats.join(',')}
              aria-invalid={!!(error || validationError)}
              aria-describedby={id + '-hint'}
              aria-label={label}
              onChange={(e) => select(e.target.files[0] ?? null)}
            />
          </div>
          {(preview || error) && (
            <Button
              variant="quiet"
              onClick={() => {
                select(null)
                input.current.focus()
              }}
            >
              {t('clear')}
            </Button>
          )}
        </div>
      </div>
      <p
        id={id + '-hint'}
        className={error || validationError ? 'field-error' : 'field-hint'}
        aria-live="polite"
      >
        {t(error || validationError) || t('imageHint')}
      </p>
    </div>
  )
}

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
}) {
  const { t } = useLanguage()

  const id = useId()
  const input = useRef(null)
  const [filename, setFilename] = useState('')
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
  function select(file) {
    const message = !file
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
    setFilename(selected?.name ?? '')
    setPreview(selected ? URL.createObjectURL(selected) : null)
    onChange(selected)
  }
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="file-choice">
        <span aria-hidden="true">{t('selectFile')}</span>
        <span aria-hidden="true">{filename || t('noFile')}</span>
        <input
          ref={input}
          id={id}
          type="file"
          name={name}
          required={required}
          accept={formats.join(',')}
          aria-invalid={!!(error || validationError)}
          aria-describedby={id + '-hint'}
          onChange={(e) => select(e.target.files[0] ?? null)}
        />
      </div>
      <p
        id={id + '-hint'}
        className={error || validationError ? 'field-error' : 'field-hint'}
        aria-live="polite"
      >
        {t(error || validationError) || t('imageHint')}
      </p>
      {(preview || error) && (
        <div className="image-choice">
          {preview && <img src={preview} alt={t('preview', { label })} />}
          <Button
            variant="quiet"
            onClick={() => {
              select(null)
              input.current.focus()
            }}
          >
            {t('clear')}
          </Button>
        </div>
      )}
    </div>
  )
}

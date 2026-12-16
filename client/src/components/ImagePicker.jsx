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
  const id = useId()
  const input = useRef(null)
  const [preview, setPreview] = useState(null)
  const [error, setError] = useState('')
  useEffect(
    () => () => {
      if (preview) URL.revokeObjectURL(preview)
    },
    [preview],
  )

  function select(file) {
    const message = !file
      ? ''
      : !formats.includes(file.type)
        ? 'Choose a JPEG, PNG or WebP image.'
        : !file.size || file.size > maxBytes
          ? 'Choose a non-empty image up to 5 MiB.'
          : ''
    if (message || !file) input.current.value = ''
    input.current.setCustomValidity(message)
    setError(message)
    const selected = message ? null : file
    setPreview(selected ? URL.createObjectURL(selected) : null)
    onChange(selected)
  }
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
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
      <p
        id={id + '-hint'}
        className={error || validationError ? 'field-error' : 'field-hint'}
        aria-live="polite"
      >
        {error || validationError || 'JPEG, PNG or WebP · Up to 5 MiB'}
      </p>
      {(preview || error) && (
        <div className="image-choice">
          {preview && <img src={preview} alt={label + ' preview'} />}
          <Button
            variant="quiet"
            onClick={() => {
              select(null)
              input.current.focus()
            }}
          >
            Clear selection
          </Button>
        </div>
      )}
    </div>
  )
}

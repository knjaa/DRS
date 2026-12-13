import { useId } from 'react'

/** Labelled input (or select, when `children` holds options) with its error message. */
export function Field({ label, hint, error, children, ...control }) {
  const id = useId()
  const describedBy = [hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ')
  const props = {
    ...control,
    id,
    required: true,
    'aria-invalid': Boolean(error),
    'aria-describedby': describedBy || undefined,
  }
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children ? <select {...props}>{children}</select> : <input {...props} />}
      {hint && (
        <p id={`${id}-hint`} className="field-hint">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} className="field-error">
          {error}
        </p>
      )}
    </div>
  )
}

import { useId, useRef } from 'react'

export function Button({ variant = 'primary', type = 'button', buttonRef, ...props }) {
  return (
    <button
      ref={buttonRef}
      type={type}
      className={variant === 'link' ? 'link-button' : 'button button-' + variant}
      {...props}
    />
  )
}

export function Badge({ children, tone = 'neutral' }) {
  return <span className={'badge badge-' + tone}>{children}</span>
}

export function ConfirmDialog({
  trigger,
  title,
  children,
  confirmLabel,
  onConfirm,
  confirmDisabled = false,
  onClose,
  confirmVariant = 'danger',
  disabled = false,
}) {
  const dialog = useRef(null)
  const cancel = useRef(null)
  const heading = useId()
  const description = useId()
  return (
    <>
      <Button
        variant="quiet"
        disabled={disabled}
        onClick={() => {
          dialog.current.showModal()
          cancel.current.focus()
        }}
      >
        {trigger}
      </Button>
      <dialog
        ref={dialog}
        aria-labelledby={heading}
        aria-describedby={description}
        onClose={onClose}
      >
        <h2 id={heading}>{title}</h2>
        <div id={description}>{children}</div>
        <div className="actions">
          <Button buttonRef={cancel} variant="quiet" onClick={() => dialog.current.close()}>
            Cancel
          </Button>
          <Button
            variant={confirmVariant}
            disabled={disabled || confirmDisabled}
            onClick={() => {
              dialog.current.close()
              onConfirm()
            }}
          >
            {confirmLabel}
          </Button>
        </div>
      </dialog>
    </>
  )
}

export function Pagination({ page, pageSize, total, onPageChange, busy = false }) {
  const pages = Math.ceil(total / pageSize)
  if (!Number.isSafeInteger(pages) || pages <= 1 || !Number.isSafeInteger(page)) return null
  const current = Math.max(1, Math.min(page, pages))
  return (
    <nav className="pagination" aria-label="Pagination">
      <Button
        variant="quiet"
        disabled={busy || current <= 1}
        onClick={() => onPageChange(current - 1)}
      >
        Previous
      </Button>
      <span role="status">
        Page {current} of {pages}
      </span>
      <Button
        variant="quiet"
        disabled={busy || current >= pages}
        onClick={() => onPageChange(current + 1)}
      >
        Next
      </Button>
    </nav>
  )
}

export function PageState({ kind, children, retry }) {
  return (
    <section className={'state state-' + kind} role={kind === 'error' ? 'alert' : 'status'}>
      {children}
      {retry && <Button onClick={retry}>Try again</Button>}
    </section>
  )
}

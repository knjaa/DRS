import { useRef, useState } from 'react'

/**
 * State of a simple form: values, one error per field, one error for the whole form, and a
 * submit handler that ignores a second submit while the first is running.
 *
 * `submit(values)` sends the request. If it rejects, `explain(error, values)` returns
 * `{ fields, form }` with the messages to show.
 */
export function useForm({ initial, validate, submit, explain }) {
  const [values, setValues] = useState(initial)
  const [errors, setErrors] = useState({})
  const [formError, setFormError] = useState(null)
  const [submitting, setSubmitting] = useState(false)
  // State changes only with the next render; two fast clicks both come before it.
  const busy = useRef(false)

  const setValue = (name, value) => {
    setValues((current) => ({ ...current, [name]: value }))
    setErrors(({ [name]: _cleared, ...others }) => others)
  }

  const showErrors = (form, fields) => {
    setErrors(fields)
    const first = [...form.elements].find((element) => fields[element.name])
    first?.focus()
  }

  const onSubmit = async (event) => {
    event.preventDefault()
    if (busy.current) return
    const form = event.currentTarget
    const invalid = validate(values)
    setFormError(null)
    showErrors(form, invalid)
    if (Object.keys(invalid).length > 0) return

    busy.current = true
    setSubmitting(true)
    try {
      await submit(values)
    } catch (error) {
      const { fields = {}, form: message = null } = explain(error, values)
      setFormError(message)
      showErrors(form, fields)
    } finally {
      busy.current = false
      setSubmitting(false)
    }
  }

  const field = (name) => ({
    name,
    value: values[name],
    error: errors[name],
    onChange: (event) => setValue(name, event.target.value),
  })

  return { values, setValue, field, formError, submitting, onSubmit }
}

/** The Engine's 422 `details` ({ field: [messages] }) as one message per field. */
export function fieldDetails(error) {
  const details = error.data?.details ?? {}
  return Object.fromEntries(
    Object.entries(details).map(([name, list]) => [
      name,
      {
        server: Array.isArray(list)
          ? list.filter((item) => typeof item === 'string').join(' ')
          : '',
      },
    ]),
  )
}

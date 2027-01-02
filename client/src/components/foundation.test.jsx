import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { AppLayout } from './AppLayout.jsx'
import { useAuth } from '../auth/AuthContext.jsx'
import { ConfirmDialog, PageState, Pagination } from './Controls.jsx'
import { ImagePicker } from './ImagePicker.jsx'

vi.mock('../auth/AuthContext.jsx', () => ({
  useAuth: vi.fn(),
  ROLES: { ADMIN: 'admin', AUTHOR: 'author', READER: 'reader' },
}))
afterEach(() => vi.restoreAllMocks())

it.each(['reader', 'author', 'admin'])(
  'links the %s to the protected account and supports keyboard skip',
  async (role) => {
    const user = userEvent.setup()
    useAuth.mockReturnValue({ status: 'authenticated', user: { first_name: 'Sam', role } })
    render(
      <MemoryRouter>
        <AppLayout />
      </MemoryRouter>,
    )
    expect(screen.getByRole('link', { name: new RegExp('Sam ' + role) })).toHaveAttribute(
      'href',
      '/account',
    )
    await user.tab()
    await user.keyboard('{Enter}')
    expect(screen.getByRole('main')).toHaveFocus()
  },
)

it('has explicit cancellation and confirmation without form submission', async () => {
  const user = userEvent.setup()
  const confirm = vi.fn()
  const { container } = render(
    <ConfirmDialog trigger="Remove" title="Remove image?" confirmLabel="Yes" onConfirm={confirm}>
      This cannot be undone. <a href="#help">Help</a>
    </ConfirmDialog>,
  )
  const dialog = container.querySelector('dialog')
  dialog.showModal = () => dialog.setAttribute('open', '')
  dialog.close = () => dialog.removeAttribute('open')
  await user.click(screen.getByText('Remove'))
  expect(screen.getByText('Cancel')).toHaveFocus()
  expect(screen.getByRole('dialog', { name: 'Remove image?' })).toHaveAccessibleDescription(
    'This cannot be undone. Help',
  )
  await user.click(screen.getByText('Cancel'))
  expect(confirm).not.toHaveBeenCalled()
  await user.click(screen.getByText('Remove'))
  await user.click(screen.getByText('Yes'))
  expect(confirm).toHaveBeenCalledOnce()
  expect(dialog.open).toBe(false)
})

it('keeps navigation within bounds when the result count shrinks', async () => {
  const change = vi.fn()
  render(<Pagination page={5} total={21} pageSize={20} onPageChange={change} />)
  expect(screen.getByRole('status')).toHaveTextContent('Page 2 of 2')
  expect(screen.getByText('Next')).toBeDisabled()
  await userEvent.setup().click(screen.getByText('Previous'))
  expect(change).toHaveBeenCalledWith(1)
})

it('releases each preview on replacement and unmount', async () => {
  const user = userEvent.setup()
  vi.spyOn(URL, 'createObjectURL')
    .mockReturnValueOnce('blob:first')
    .mockReturnValueOnce('blob:second')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  const { unmount } = render(<ImagePicker label="Photo" onChange={vi.fn()} />)
  for (const name of ['first', 'second']) {
    await user.upload(
      screen.getByLabelText('Photo'),
      new File(['test'], name, { type: 'image/png' }),
    )
    expect(screen.getByRole('img')).toHaveAttribute('src', 'blob:' + name)
  }
  expect(revoke.mock.calls).toEqual([['blob:first']])
  unmount()
  expect(revoke.mock.calls).toEqual([['blob:first'], ['blob:second']])
})

it('bounds one-based pagination and blocks requests while busy', async () => {
  const change = vi.fn()
  const user = userEvent.setup()
  const view = (page, busy = false) => (
    <Pagination page={page} pageSize={20} total={21} onPageChange={change} busy={busy} />
  )
  const { rerender } = render(view(1))
  expect(screen.getByText('Previous')).toBeDisabled()
  await user.click(screen.getByText('Next'))
  expect(change).toHaveBeenCalledWith(2)
  rerender(view(2, true))
  expect(screen.getByText('Previous')).toBeDisabled()
  expect(screen.getByText('Next')).toBeDisabled()
})

it('announces empty and error states and allows retry', async () => {
  const retry = vi.fn()
  const { rerender } = render(<PageState kind="empty">No results</PageState>)
  expect(screen.getByRole('status')).toHaveTextContent('No results')
  rerender(
    <PageState kind="error" retry={retry}>
      Offline
    </PageState>,
  )
  expect(screen.getByRole('alert')).toHaveTextContent('Offline')
  await userEvent.setup().click(screen.getByText('Try again'))
  expect(retry).toHaveBeenCalledOnce()
})

it.each(['image/jpeg', 'image/webp', 'image/png'])(
  'previews and clears %s at the limit',
  async (type) => {
    const user = userEvent.setup()
    const change = vi.fn()
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    render(<ImagePicker label="Photo" onChange={change} />)
    const input = screen.getByLabelText('Photo')
    const file = new File([new Uint8Array(5242880)], 'test', { type })
    await user.upload(input, file)
    expect(screen.getByAltText('Photo preview')).toHaveAttribute('src', 'blob:preview')
    expect(change).toHaveBeenCalledWith(file)
    await user.click(screen.getByText('Clear selection'))
    expect(revoke).toHaveBeenCalledWith('blob:preview')
    expect(change).toHaveBeenLastCalledWith(null)
    expect(input).toHaveFocus()
  },
)

it.each([
  ['image/svg+xml', 10],
  ['image/png', 5242881],
  ['image/jpeg', 0],
])('rejects invalid %s files', async (type, size) => {
  const change = vi.fn()
  render(<ImagePicker label="Photo" onChange={change} />)
  const input = screen.getByLabelText('Photo')
  await userEvent
    .setup({ applyAccept: false })
    .upload(input, new File([new Uint8Array(size)], 'test', { type }))
  expect(input).toBeInvalid()
  expect(change).toHaveBeenCalledWith(null)
  expect(screen.queryByRole('img')).toBeNull()
})

it('prevents file navigation, rejects multiple drops and restores the original after removal', async () => {
  const user = userEvent.setup()
  const change = vi.fn()
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:drop')
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  render(
    <ImagePicker label="Photo" onChange={change}>
      <img alt="Original" src="/old.jpg" />
    </ImagePicker>,
  )
  const area = screen.getByAltText('Original').parentElement
  const file = new File(['test'], 'lake.png', { type: 'image/png' })
  const dataTransfer = { types: ['Files'], files: [file] }
  expect(fireEvent.drop(document.body, { dataTransfer })).toBe(false)
  fireEvent.dragOver(area, { dataTransfer })
  expect(area).toHaveClass('dragging')
  fireEvent.drop(area, { dataTransfer: { ...dataTransfer, files: [file, file] } })
  expect(screen.getByText('Choose one photo at a time.')).toBeVisible()
  expect(change).toHaveBeenLastCalledWith(null)
  fireEvent.drop(area, { dataTransfer })
  expect(change).toHaveBeenLastCalledWith(file)
  expect(screen.getByAltText('Photo preview')).toBeVisible()
  await user.click(screen.getByText('Clear selection'))
  expect(screen.getByAltText('Original')).toBeVisible()
  expect(revoke).toHaveBeenCalledWith('blob:drop')
})

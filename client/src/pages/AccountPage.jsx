import { useAuth } from '../auth/AuthContext.jsx'

/** Who is signed in. Read-only: the profile module (R13) can replace this page. */
export function AccountPage() {
  const { user } = useAuth()
  return (
    <section className="card">
      <h1>Your account</h1>
      <dl className="facts">
        <dt>Name</dt>
        <dd>
          {user.first_name} {user.last_name}
        </dd>
        <dt>E-mail</dt>
        <dd>{user.email}</dd>
        <dt>Role</dt>
        <dd>{user.role}</dd>
      </dl>
    </section>
  )
}

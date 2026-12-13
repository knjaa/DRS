import { Link } from 'react-router'
import { useAuth } from '../auth/AuthContext.jsx'

export function HomePage() {
  const { status, user } = useAuth()
  return (
    <section className="hero">
      <h1>{user ? `Welcome back, ${user.first_name}` : 'Know the water before you cast'}</h1>
      <p>Fishing locations, catch logs and forecasts, shared by the people who fish there.</p>
      {status === 'anonymous' && (
        <div className="actions">
          <Link className="button" to="/register">
            Create an account
          </Link>
          <Link className="button button-quiet" to="/login">
            Sign in
          </Link>
        </div>
      )}
    </section>
  )
}

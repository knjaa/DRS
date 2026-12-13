import { Link } from 'react-router'

export function NotFoundPage() {
  return (
    <section className="state">
      <h1>Page not found</h1>
      <p>The address may be mistyped, or the page may have moved.</p>
      <Link className="button" to="/">
        Back to home
      </Link>
    </section>
  )
}

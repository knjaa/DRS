// Route guards. They only decide what to show: the Engine authorises every request itself.
import { Navigate, Outlet, useLocation } from 'react-router'
import { Forbidden, SessionLoading, SessionUnavailable } from '../components/SessionStates.jsx'
import { useAuth } from './AuthContext.jsx'

/**
 * Only for signed-in users and, with `roles`, only for those roles:
 *
 *   <Route element={<RequireAuth roles={[ROLES.AUTHOR]} />}>
 *     <Route path="locations/new" element={<NewLocationPage />} />
 *   </Route>
 *
 * Also works as a wrapper: <RequireAuth>...</RequireAuth>. Roles are not ranked: an admin gets
 * in only where ROLES.ADMIN is listed.
 */
export function RequireAuth({ roles, children }) {
  const { status, hasRole } = useAuth()
  const location = useLocation()

  if (status === 'loading') return <SessionLoading />
  if (status === 'unavailable') return <SessionUnavailable />
  if (status !== 'authenticated') return <Navigate to="/login" replace state={{ from: location }} />
  if (roles && !hasRole(...roles)) return <Forbidden />
  return children ?? <Outlet />
}

/** Login and registration: a signed-in user goes to the page they came for, or home. */
export function GuestOnly() {
  const { status } = useAuth()
  const location = useLocation()

  if (status === 'loading') return <SessionLoading />
  if (status === 'unavailable') return <SessionUnavailable />
  if (status === 'authenticated') return <Navigate to={location.state?.from ?? '/'} replace />
  return <Outlet />
}

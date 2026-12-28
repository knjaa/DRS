import { Preferences } from './preferences.jsx'
import { HashRouter, Route, Routes } from 'react-router'
import { AuthProvider, ROLES } from './auth/AuthContext.jsx'
import { GuestOnly, RequireAuth } from './auth/guards.jsx'
import { AppLayout } from './components/AppLayout.jsx'
import { diagnosticsEnabled } from './diagnostics.js'
import { AccountPage } from './pages/AccountPage.jsx'
import { RoleRequestsPage } from './pages/RoleRequestsPage.jsx'
import { UsersPage } from './pages/UsersPage.jsx'
import { DiagnosticsPage } from './pages/DiagnosticsPage.jsx'
import { HomePage } from './pages/HomePage.jsx'
import { LocationsPage, LocationPage, FavoritesPage } from './pages/LocationsPage.jsx'
import { NewLocationPage } from './pages/LocationManager.jsx'
import { LoginPage } from './pages/LoginPage.jsx'
import { NotFoundPage } from './pages/NotFoundPage.jsx'
import { RegisterPage } from './pages/RegisterPage.jsx'

// Hash URLs (/#/login) survive a reload on every host. Path URLs would need a rewrite rule on
// Vercel, which does not exist yet (docs/architecture.md D21).
export default function App() {
  return (
    <Preferences>
      <HashRouter>
        <AuthProvider>
          <Routes>
            <Route element={<AppLayout />}>
              <Route index element={<HomePage />} />
              <Route path="locations" element={<LocationsPage />} />
              <Route element={<RequireAuth roles={[ROLES.AUTHOR]} />}>
                <Route path="locations/new" element={<NewLocationPage />} />
              </Route>
              <Route path="locations/:locationId" element={<LocationPage />} />
              <Route element={<RequireAuth roles={[ROLES.READER, ROLES.AUTHOR]} />}>
                <Route path="favorites" element={<FavoritesPage />} />
              </Route>
              <Route element={<GuestOnly />}>
                <Route path="login" element={<LoginPage />} />
                <Route path="register" element={<RegisterPage />} />
              </Route>
              <Route element={<RequireAuth />}>
                <Route path="account" element={<AccountPage />} />
              </Route>
              <Route element={<RequireAuth roles={[ROLES.ADMIN]} />}>
                <Route path="admin/role-requests" element={<RoleRequestsPage />} />
                <Route path="admin/users" element={<UsersPage />} />
              </Route>
              {diagnosticsEnabled() && <Route path="diagnostics" element={<DiagnosticsPage />} />}
              <Route path="*" element={<NotFoundPage />} />
            </Route>
          </Routes>
        </AuthProvider>
      </HashRouter>
    </Preferences>
  )
}

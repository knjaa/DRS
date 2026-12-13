import { HashRouter, Route, Routes } from 'react-router'
import { AuthProvider } from './auth/AuthContext.jsx'
import { GuestOnly, RequireAuth } from './auth/guards.jsx'
import { AppLayout } from './components/AppLayout.jsx'
import { diagnosticsEnabled } from './diagnostics.js'
import { AccountPage } from './pages/AccountPage.jsx'
import { DiagnosticsPage } from './pages/DiagnosticsPage.jsx'
import { HomePage } from './pages/HomePage.jsx'
import { LoginPage } from './pages/LoginPage.jsx'
import { NotFoundPage } from './pages/NotFoundPage.jsx'
import { RegisterPage } from './pages/RegisterPage.jsx'

// Hash URLs (/#/login) survive a reload on every host. Path URLs would need a rewrite rule on
// Vercel, which does not exist yet (docs/architecture.md D21).
export default function App() {
  return (
    <HashRouter>
      <AuthProvider>
        <Routes>
          <Route element={<AppLayout />}>
            <Route index element={<HomePage />} />
            <Route element={<GuestOnly />}>
              <Route path="login" element={<LoginPage />} />
              <Route path="register" element={<RegisterPage />} />
            </Route>
            <Route element={<RequireAuth />}>
              <Route path="account" element={<AccountPage />} />
            </Route>
            {diagnosticsEnabled() && <Route path="diagnostics" element={<DiagnosticsPage />} />}
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Routes>
      </AuthProvider>
    </HashRouter>
  )
}

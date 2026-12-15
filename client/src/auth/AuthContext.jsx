import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import {
  api,
  ApiError,
  clearToken,
  getToken,
  getTokenExpiry,
  onUnauthorized,
  storeToken,
  TOKEN_KEY,
} from '../api/http.js'
import { closeSocket, reconnectSocket, retrySocket, socket } from '../api/socket.js'
import { avatarSource, replaceAvatar, updateProfile } from '../api/profile.js'
import { profileFields, validateProfile } from './validation.js'

export const ROLES = Object.freeze({ READER: 'reader', AUTHOR: 'author', ADMIN: 'admin' })

const ANONYMOUS = { status: 'anonymous', user: null }
const LOADING = { status: 'loading', user: null }
// A token is stored, but the Engine could not confirm it (network failure, 503).
const UNAVAILABLE = { status: 'unavailable', user: null }

const AuthContext = createContext(null)
const privateFields = [...profileFields, 'id', 'role', 'created_at', 'avatar_url']

async function fetchUser() {
  const user = await api('/users/me')
  if (!user?.id || !user.role) throw new ApiError('Unexpected response', { status: 0 })
  return user
}

/**
 * The current session:
 * - `status`: 'loading' | 'anonymous' | 'authenticated' | 'unavailable'
 * - `user`: the `UserPrivate` object from GET /api/users/me, or null
 * - `hasRole(...roles)`: whether the user's current database role is one of `roles`
 * - `login({ email, password })`: rejects with ApiError if the Engine refuses
 * - `logout()`, `refreshUser()`, `retry()` (check an 'unavailable' session again)
 * - `notice`, `dismissNotice()`: why the last session ended, shown by AppLayout
 */
export function useAuth() {
  const auth = useContext(AuthContext)
  if (!auth) throw new Error('useAuth() needs an <AuthProvider>')
  return auth
}

export function AuthProvider({ children }) {
  const [session, setSession] = useState(() => (getToken() ? LOADING : ANONYMOUS))
  const [notice, setNotice] = useState(null)
  // Grows whenever the session starts or ends. An answer to a request from an earlier epoch is
  // ignored, so it cannot bring back a session that is over.
  const epoch = useRef(0)
  const requested = useRef(0)
  const applied = useRef(0)
  // Storage events can arrive after another tab has already replaced the token.
  const confirmedToken = useRef(null)
  const isSessionCurrent = useCallback(() => {
    return (
      session.generation === epoch.current &&
      confirmedToken.current !== null &&
      confirmedToken.current === getToken()
    )
  }, [session.generation])

  const refreshUser = useCallback(() => {
    const token = getToken()
    if (!token) return Promise.resolve()
    const startedIn = epoch.current
    const order = ++requested.current
    const isStale = () => epoch.current !== startedIn || getToken() !== token
    return fetchUser().then(
      (user) => {
        if (isStale() || order < applied.current) return
        applied.current = order
        confirmedToken.current = token
        setSession({ status: 'authenticated', user, generation: startedIn })
      },
      () => {
        // A 401 has already ended the session (onUnauthorized below). Anything else says nothing
        // about the token, so keep it, and keep showing a user that was confirmed before.
        if (isStale()) return
        setSession((current) => (current.user ? current : UNAVAILABLE))
      },
    )
  }, [])

  const saveProfile = useCallback(
    async (changes, file, signal) => {
      const owner = session.user
      const token = getToken()
      if (
        !token ||
        token !== confirmedToken.current ||
        ![ROLES.READER, ROLES.AUTHOR].includes(owner?.role)
      ) {
        throw new ApiError('Not permitted', { status: 403 })
      }
      const startedIn = epoch.current
      const order = ++requested.current
      let updated
      try {
        updated = file ? await replaceAvatar(file, signal) : await updateProfile(changes, signal)
      } catch (error) {
        if (
          error.status === 403 &&
          !signal.aborted &&
          startedIn === epoch.current &&
          token === getToken()
        )
          void refreshUser()
        throw error
      }
      if (
        signal.aborted ||
        startedIn !== epoch.current ||
        token !== getToken() ||
        order < applied.current
      )
        return false
      if (
        updated?.id !== owner.id ||
        updated.role !== owner.role ||
        !privateFields.every((name) => Object.hasOwn(updated, name)) ||
        Object.keys(updated).length !== privateFields.length ||
        !profileFields.every((name) => typeof updated[name] === 'string') ||
        Object.keys(validateProfile(updated)).length ||
        updated.created_at !== owner.created_at ||
        (file
          ? !avatarSource(updated.avatar_url) || updated.avatar_url === owner.avatar_url
          : updated.avatar_url !== owner.avatar_url ||
            !Object.entries(changes).every(([name, value]) =>
              name === 'email' ? updated.email === value.toLowerCase() : updated[name] === value,
            ))
      )
        return false
      // Ignore reads started before this confirmation, including socket refreshes in flight.
      applied.current = ++requested.current
      setSession({ status: 'authenticated', user: updated, generation: startedIn })
      return true
    },
    [session.user, refreshUser],
  )

  const retry = useCallback(() => {
    setSession((current) => (current.status === 'unavailable' ? LOADING : current))
    return refreshUser()
  }, [refreshUser])

  const endSession = useCallback((reason) => {
    confirmedToken.current = null
    epoch.current += 1
    clearToken()
    setSession(ANONYMOUS)
    setNotice(reason)
    reconnectSocket() // continue anonymously
  }, [])

  const login = useCallback(
    async ({ email, password }) => {
      const startedIn = epoch.current
      setNotice(null)
      const token = await api('/auth/login', {
        method: 'POST',
        body: { email, password },
        auth: false,
      })
      if (!token?.access_token) throw new ApiError('Unexpected response', { status: 0 })
      if (epoch.current !== startedIn) return
      epoch.current += 1
      storeToken(token.access_token, token.expires_in)
      setSession(LOADING)
      reconnectSocket()
      await refreshUser()
    },
    [refreshUser],
  )

  const logout = useCallback(async () => {
    const token = getToken()
    if (!token) return
    // Local state first: the user is signed out here whatever the Engine answers.
    endSession(null)
    try {
      await api('/auth/logout', {
        method: 'POST',
        auth: false,
        headers: { Authorization: `Bearer ${token}` },
      })
    } catch (error) {
      // 401: the token was already unusable, which is what logout is for.
      if (error.status !== 401) setNotice('revocation_unconfirmed')
    }
  }, [endSession])

  useEffect(() => {
    const onHello = (payload) => {
      // The Engine drops a user's sockets when their role changes, so every authenticated
      // (re)connection is also the moment to read the current role.
      if (payload?.authenticated) refreshUser()
    }
    const onConnectError = async (error) => {
      if (error.message !== 'unauthorized') return
      const refusedIn = epoch.current
      await refreshUser()
      // Still the same session: REST did not reject the token. Try again, with back-off.
      if (epoch.current === refusedIn) retrySocket()
    }
    const onStorage = (event) => {
      // Another tab signed in or out (key is null after localStorage.clear()).
      if (event.key !== null && event.key !== TOKEN_KEY) return
      confirmedToken.current = null
      const signedIn = Boolean(getToken())
      epoch.current += 1
      setNotice(signedIn ? null : 'ended_elsewhere')
      setSession(signedIn ? LOADING : ANONYMOUS)
      reconnectSocket()
      refreshUser()
    }

    const stopListening = onUnauthorized(() => endSession('rejected'))
    window.addEventListener('storage', onStorage)
    socket.on('system:hello', onHello)
    socket.on('connect_error', onConnectError)
    refreshUser()
    socket.connect()
    return () => {
      epoch.current += 1
      stopListening()
      window.removeEventListener('storage', onStorage)
      socket.off('system:hello', onHello)
      socket.off('connect_error', onConnectError)
      closeSocket()
    }
  }, [refreshUser, endSession])

  // Tokens live exactly 60 minutes and there is no refresh token.
  useEffect(() => {
    if (session.status === 'anonymous') return undefined
    const expiresAt = getTokenExpiry()
    if (expiresAt === null) return undefined // unknown: the Engine's 401 decides
    const timer = setTimeout(() => endSession('expired'), Math.max(0, expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [session.status, endSession])

  const value = useMemo(
    () => ({
      ...session,
      hasRole: (...roles) => session.user !== null && roles.includes(session.user.role),
      login,
      logout,
      refreshUser,
      saveProfile,
      isSessionCurrent,
      retry,
      notice,
      dismissNotice: () => setNotice(null),
    }),
    [session, login, logout, refreshUser, saveProfile, isSessionCurrent, retry, notice],
  )
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

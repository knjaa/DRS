import { useLanguage } from '../preferences.jsx'
import { useEffect, useState } from 'react'
import { describeError } from '../api/errors.js'
import { api } from '../api/http.js'
import { socket } from '../api/socket.js'

// Development only (see ../diagnostics.js): shows Engine health and demonstrates the
// Client -> Engine (REST) -> Redis queue -> Worker -> Engine (Socket.IO) -> Client round trip.
export function DiagnosticsPage() {
  const { t, time, language } = useLanguage()

  const [health, setHealth] = useState(null)
  const [sid, setSid] = useState(() => (socket.connected ? socket.id : null))
  const [events, setEvents] = useState([])

  useEffect(() => {
    // A degraded Engine answers 503 with its full report; show it instead of an error.
    api('/health', { acceptStatuses: [503] })
      .then(setHealth)
      .catch((e) =>
        setHealth({ status: 'unreachable', failure: describeError(e), error: e.message }),
      )

    const log = (name) => (payload) =>
      setEvents((prev) => [{ name, payload, at: Date.now() }, ...prev].slice(0, 20))
    const onHello = (payload) => {
      setSid(payload.sid)
      log('system:hello')(payload)
    }
    const onPong = log('system:pong')
    const onDisconnect = () => setSid(null)
    socket.on('system:hello', onHello)
    socket.on('system:pong', onPong)
    socket.on('disconnect', onDisconnect)
    return () => {
      socket.off('system:hello', onHello)
      socket.off('system:pong', onPong)
      socket.off('disconnect', onDisconnect)
    }
  }, [])

  const ping = async () => {
    const at = Date.now()
    const payload = await api('/system/ping', { method: 'POST', body: { sid } }).catch((e) => ({
      failure: describeError(e),
    }))
    setEvents((prev) => [{ name: 'POST /api/system/ping', payload, at }, ...prev])
  }

  return (
    <section className="diagnostics">
      <h1>{t('diagnostics')}</h1>
      <p>{t('development')}</p>

      <h2>{t('health')}</h2>
      <pre data-testid="health">
        {health?.failure
          ? JSON.stringify(
              {
                status: health.status,
                error: language === 'en' ? health.error : t(health.failure),
              },
              null,
              2,
            )
          : health
            ? JSON.stringify(health, null, 2)
            : t('loading')}
      </pre>

      <h2>{t('worker')}</h2>
      <p>
        {t('socket')}{' '}
        {sid ? (
          <code>
            {t('connected')} ({sid})
          </code>
        ) : (
          t('connecting')
        )}
      </p>
      <button type="button" className="button" onClick={ping} disabled={!sid}>
        {t('ping')}
      </button>
      <ul>
        {events.map((e, i) => (
          <li key={i}>
            <code>{time(e.at)}</code> <strong>{e.name}</strong>{' '}
            <code>{e.payload?.failure ? t(e.payload.failure) : JSON.stringify(e.payload)}</code>
          </li>
        ))}
      </ul>
    </section>
  )
}

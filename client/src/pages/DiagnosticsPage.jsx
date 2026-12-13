import { useEffect, useState } from 'react'
import { api } from '../api/http.js'
import { socket } from '../api/socket.js'

// Development only (see ../diagnostics.js): shows Engine health and demonstrates the
// Client -> Engine (REST) -> Redis queue -> Worker -> Engine (Socket.IO) -> Client round trip.
export function DiagnosticsPage() {
  const [health, setHealth] = useState(null)
  const [sid, setSid] = useState(() => (socket.connected ? socket.id : null))
  const [events, setEvents] = useState([])

  useEffect(() => {
    // A degraded Engine answers 503 with its full report; show it instead of an error.
    api('/health', { acceptStatuses: [503] })
      .then(setHealth)
      .catch((e) => setHealth({ status: 'unreachable', error: e.message }))

    const log = (name) => (payload) =>
      setEvents((prev) =>
        [{ name, payload, at: new Date().toLocaleTimeString() }, ...prev].slice(0, 20),
      )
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
    const at = new Date().toLocaleTimeString()
    const payload = await api('/system/ping', { method: 'POST', body: { sid } }).catch((e) => ({
      error: e.message,
    }))
    setEvents((prev) => [{ name: 'POST /api/system/ping', payload, at }, ...prev])
  }

  return (
    <section className="diagnostics">
      <h1>Diagnostics</h1>
      <p>Checks of the running stack, for development only.</p>

      <h2>Engine health</h2>
      <pre data-testid="health">{health ? JSON.stringify(health, null, 2) : 'loading…'}</pre>

      <h2>Worker round trip</h2>
      <p>Socket: {sid ? <code>connected ({sid})</code> : 'connecting…'}</p>
      <button type="button" className="button" onClick={ping} disabled={!sid}>
        Ping worker
      </button>
      <ul>
        {events.map((e, i) => (
          <li key={i}>
            <code>{e.at}</code> <strong>{e.name}</strong> <code>{JSON.stringify(e.payload)}</code>
          </li>
        ))}
      </ul>
    </section>
  )
}

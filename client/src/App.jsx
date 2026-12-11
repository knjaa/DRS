import { useEffect, useState } from 'react'
import { api } from './api/http.js'
import { socket } from './api/socket.js'

// Bootstrap page: shows Engine health and demonstrates the
// Client -> Engine (REST) -> Redis queue -> Worker -> Engine (Socket.IO) -> Client round trip.
export default function App() {
  const [health, setHealth] = useState(null)
  const [sid, setSid] = useState(null)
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
    socket.on('system:hello', onHello)
    socket.on('system:pong', onPong)
    socket.connect()
    return () => {
      socket.off('system:hello', onHello)
      socket.off('system:pong', onPong)
      socket.disconnect()
    }
  }, [])

  const ping = async () => {
    const res = await api('/system/ping', { method: 'POST', body: { sid } })
    setEvents((prev) => [
      { name: 'POST /api/system/ping', payload: res, at: new Date().toLocaleTimeString() },
      ...prev,
    ])
  }

  return (
    <main
      style={{
        fontFamily: 'system-ui, sans-serif',
        maxWidth: 760,
        margin: '2rem auto',
        padding: '0 1rem',
      }}
    >
      <h1>DRS Fishing Platform</h1>
      <p>
        Architecture bootstrap. Feature pages are pending — see <code>docs/architecture.md</code>.
      </p>

      <h2>Engine health</h2>
      <pre data-testid="health">{health ? JSON.stringify(health, null, 2) : 'loading…'}</pre>

      <h2>Worker round trip</h2>
      <p>Socket: {sid ? <code>connected ({sid})</code> : 'connecting…'}</p>
      <button onClick={ping} disabled={!sid}>
        Ping worker
      </button>
      <ul>
        {events.map((e, i) => (
          <li key={i}>
            <code>{e.at}</code> <strong>{e.name}</strong> <code>{JSON.stringify(e.payload)}</code>
          </li>
        ))}
      </ul>
    </main>
  )
}

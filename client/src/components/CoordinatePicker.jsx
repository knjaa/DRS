import { useState, useRef, useEffect } from 'react'
import 'leaflet/dist/leaflet.css'
import { decimal, validCoordinate } from '../api/locations.js'
import { useLanguage } from '../preferences.jsx'
import { Field } from './Field.jsx'

function point({ latitude, longitude }) {
  return validCoordinate(latitude, 90) && validCoordinate(longitude, 180)
    ? [Number(latitude), Number(longitude)]
    : null
}

export function CoordinatePicker({ item, errors }) {
  const { t } = useLanguage()
  const [values, setValues] = useState(() => ({
    latitude: item ? decimal(item.latitude) : '',
    longitude: item ? decimal(item.longitude) : '',
  }))
  const initial = useRef(point(values))
  const container = useRef(null)
  const picker = useRef(null)
  const [ready, setReady] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let map, observer
    const el = container.current
    let active = true
    import('leaflet')
      .then(({ default: L }) => {
        if (!active) return
        map = L.map(el, {
          scrollWheelZoom: false,
          zoomControl: false,
          maxBounds: [
            [-90, -180],
            [90, 180],
          ],
          minZoom: 2,
        })
        map.setView(initial.current || [44, 20.8], initial.current ? 12 : 6)
        L.control.zoom({ position: 'topright' }).addTo(map)
        map.attributionControl.setPrefix(false)
        const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
          maxZoom: 19,
          noWrap: true,
          referrerPolicy: 'strict-origin-when-cross-origin',
          attribution:
            '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
        })
        tiles.on('tileerror', () => setFailed(true)).addTo(map)
        const pin = L.marker([0, 0], {
          draggable: true,
          keyboard: false,
          icon: L.divIcon({
            className: 'coordinate-pin',
            iconSize: [26, 26],
            iconAnchor: [13, 29],
          }),
        })
        function choose({ lat, lng }) {
          if (el.closest('fieldset:disabled')) {
            if (picker.current.last) pin.setLatLng(picker.current.last)
            return
          }
          setValues({
            latitude: decimal(lat),
            longitude: decimal(Math.max(-180, Math.min(180, lng))),
          })
        }
        map.on('click', (e) => choose(e.latlng))
        pin.on('dragend', () => choose(pin.getLatLng()))
        picker.current = { map, pin }
        if (window.ResizeObserver) {
          observer = new ResizeObserver(() => map.invalidateSize())
          observer.observe(el)
        }
        setReady(true)
      })
      .catch(() => {
        if (active) setFailed(true)
      })
    return () => {
      active = false
      observer?.disconnect()
      picker.current?.pin.off('dragend')
      picker.current = null
      map?.remove()
    }
  }, [])
  useEffect(() => {
    if (!ready || !picker.current) return
    const { pin, map } = picker.current
    const next = point(values)
    if (!next) {
      pin.remove()
      return
    }
    picker.current.last = next
    pin.setLatLng(next).addTo(map)
    if (!map.getBounds().contains(next)) map.panTo(next, { animate: false })
  }, [values, ready])

  useEffect(() => {
    for (const direction of ['in', 'out']) {
      const control = container.current.querySelector('.leaflet-control-zoom-' + direction)
      if (control) {
        control.title = t(direction === 'in' ? 'zoomInMap' : 'zoomOutMap')
        control.setAttribute('aria-label', control.title)
      }
    }
  }, [t, ready])
  return (
    <div className="editor-basic">
      <div>
        {['latitude', 'longitude'].map((name) => (
          <Field
            key={name}
            name={name}
            label={t(name)}
            hint={t(name === 'latitude' ? 'latHint' : 'lonHint')}
            inputMode="decimal"
            error={errors[name]}
            value={values[name]}
            onChange={(event) => setValues({ ...values, [name]: event.target.value })}
          />
        ))}
        <p className="field-hint" role="status">
          {t(failed ? 'pickError' : 'pickHint')}
        </p>
      </div>
      <div className="coordinate-map" role="region" aria-label={t('mapLocation')} ref={container} />
    </div>
  )
}

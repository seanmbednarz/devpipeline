import { useCallback, useEffect, useRef, useState } from 'react'
import Map, {
  Marker,
  Popup,
  NavigationControl,
  AttributionControl,
  type MapRef,
} from 'react-map-gl/maplibre'
import 'maplibre-gl/dist/maplibre-gl.css'
import type { Property } from '../types'
import { STATUS_META } from '../types'
import { formatSf } from '../lib/format'
import { MAP_STYLE, ATTRIBUTION, transformRequest } from '../lib/mapStyle'
import { add3dBuildings, buildingIdAt, pitchForZoom, setSelectedBuilding } from '../lib/buildings3d'
import { addGhostLayers, ghostsFor, massingFor, setGhosts } from '../lib/massing'

interface MapPaneProps {
  properties: Property[]
  selectedId: string | null
  hoveredId: string | null
  onSelect: (id: string | null) => void
  onHover: (id: string | null) => void
  /** When adding a property: clicks drop the new pin instead of deselecting. */
  adding?: boolean
  newLocation?: { lat: number; lng: number } | null
  onMapClick?: (lng: number, lat: number) => void
}

// Greater Austin default view — used before the first fit.
const DEFAULT_VIEW = { longitude: -97.74, latitude: 30.31, zoom: 9.4 }
const FIT_PADDING = { top: 70, bottom: 70, left: 70, right: 70 }
/** Zoom a selected project flies to, close enough to see its building in 3D. */
const SELECT_ZOOM = 16
/** How far (m) a pin may sit from a footprint and still count as that building. */
const NEAR_M = 40

function fit(map: MapRef, props: Property[]) {
  const geo = props.filter((p) => p.lat != null && p.lng != null)
  if (geo.length === 0) return
  if (geo.length === 1) {
    map.flyTo({ center: [geo[0].lng!, geo[0].lat!], zoom: 13, duration: 700 })
    return
  }
  const lngs = geo.map((p) => p.lng!)
  const lats = geo.map((p) => p.lat!)
  map.fitBounds(
    [
      [Math.min(...lngs), Math.min(...lats)],
      [Math.max(...lngs), Math.max(...lats)],
    ],
    { padding: FIT_PADDING, duration: 700, maxZoom: 13 },
  )
}

export function MapPane({
  properties,
  selectedId,
  hoveredId,
  onSelect,
  onHover,
  adding = false,
  newLocation = null,
  onMapClick,
}: MapPaneProps) {
  const mapRef = useRef<MapRef>(null)
  const loaded = useRef(false)
  const geo = properties.filter((p) => p.lat != null && p.lng != null)
  const fitKey = geo.map((p) => p.id).join(',')

  // Re-fit whenever the visible set changes (filters/search/pipeline).
  useEffect(() => {
    if (loaded.current && mapRef.current) fit(mapRef.current, properties)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey])

  // The basemap building currently lit for the selected project.
  const litBuilding = useRef<string | number | null>(null)
  // A selected built / UC project with no basemap building to light gets a box instead.
  const [unlitId, setUnlitId] = useState<string | null>(null)
  const [styleReady, setStyleReady] = useState(false)

  // When a property is selected, fly in (tilting into 3D) and light its building.
  useEffect(() => {
    const ref = mapRef.current
    if (!loaded.current || !ref) return
    const map = ref.getMap()
    const p = selectedId == null ? null : geo.find((g) => g.id === selectedId)
    setUnlitId(null)
    if (!p) {
      setSelectedBuilding(map, litBuilding.current, null, '')
      litBuilding.current = null
      return
    }
    // Offset puts the pin below centre so the building (lit or boxed) rises into view.
    map.flyTo({
      center: [p.lng!, p.lat!],
      zoom: Math.max(map.getZoom(), SELECT_ZOOM),
      offset: [0, 120],
      duration: 1100,
      essential: true,
    })

    // Proposed projects are mostly empty lots or buildings due to be replaced,
    // so only built / under-construction projects get a lit building.
    let cancelled = false
    const light = () => {
      if (cancelled) return
      const id = p.status === 'proposed' ? null : buildingIdAt(map, p.lng!, p.lat!, p.sf, NEAR_M)
      setSelectedBuilding(map, litBuilding.current, id, STATUS_META[p.status].color)
      litBuilding.current = id
      if (p.status !== 'proposed' && id == null) setUnlitId(p.id)
    }
    map.once('idle', light)
    return () => {
      cancelled = true
      map.off('idle', light)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId])

  // Massing boxes: proposed projects, plus the selected project if it has no lit building.
  const ghostKey = geo.map((p) => `${p.id}:${p.status}:${p.lat}:${p.lng}:${p.sf}:${p.stories ?? ''}:${p.buildings ?? ''}`).join('|')
  useEffect(() => {
    const ref = mapRef.current
    if (!styleReady || !ref) return
    setGhosts(ref.getMap(), ghostsFor(geo, selectedId, unlitId))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [styleReady, ghostKey, selectedId, unlitId])

  const onLoad = useCallback(() => {
    loaded.current = true
    const ref = mapRef.current
    if (!ref) return
    const map = ref.getMap()
    add3dBuildings(map)
    addGhostLayers(map)
    setStyleReady(true)
    // Tilt follows zoom (flat across the metro, 3D up close). Rotation stays free.
    map.transformCameraUpdate = ({ zoom }) => ({ pitch: pitchForZoom(zoom ?? map.getZoom()) })
    fit(ref, properties)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitKey])

  const selected = geo.find((p) => p.id === selectedId) ?? null
  const boxed = selected && (selected.status === 'proposed' || selected.id === unlitId) ? massingFor(selected) : null

  return (
    <div className="relative h-full w-full">
      <Map
        ref={mapRef}
        initialViewState={DEFAULT_VIEW}
        mapStyle={MAP_STYLE}
        transformRequest={transformRequest}
        attributionControl={false}
        onLoad={onLoad}
        cursor={adding ? 'crosshair' : undefined}
        onClick={(e) => {
          if (adding && onMapClick) onMapClick(e.lngLat.lng, e.lngLat.lat)
          else onSelect(null)
        }}
        style={{ position: 'absolute', inset: 0 }}
      >
        <NavigationControl position="top-right" showCompass visualizePitch />
        <AttributionControl compact customAttribution={ATTRIBUTION} />

        {adding && newLocation && (
          <Marker longitude={newLocation.lng} latitude={newLocation.lat} anchor="bottom">
            <svg width="30" height="40" viewBox="0 0 30 40" style={{ filter: 'drop-shadow(0 2px 3px rgba(0,0,0,.4))' }}>
              <path
                d="M15 0C7 0 1 6 1 14c0 9 14 26 14 26s14-17 14-26C29 6 23 0 15 0z"
                fill="#D6001C"
                stroke="#fff"
                strokeWidth="2"
              />
              <circle cx="15" cy="14" r="5" fill="#fff" />
            </svg>
          </Marker>
        )}

        {geo.map((p) => {
          const meta = STATUS_META[p.status]
          const isSelected = p.id === selectedId
          const isHovered = p.id === hoveredId
          const active = isSelected || isHovered
          return (
            <Marker
              key={p.id}
              longitude={p.lng!}
              latitude={p.lat!}
              anchor="center"
              onClick={(e) => {
                e.originalEvent.stopPropagation()
                onSelect(isSelected ? null : p.id)
              }}
            >
              <div
                onMouseEnter={() => onHover(p.id)}
                onMouseLeave={() => onHover(null)}
                className="flex items-center justify-center rounded-full font-ui font-bold cursor-pointer transition-transform"
                style={{
                  width: active ? 30 : 24,
                  height: active ? 30 : 24,
                  fontSize: active ? 13 : 11,
                  background: meta.color,
                  color: meta.onColor,
                  border: `2px solid ${isSelected ? '#FFFFFF' : 'rgba(255,255,255,0.85)'}`,
                  boxShadow: isSelected
                    ? '0 0 0 3px rgba(63,68,67,0.85), 0 2px 6px rgba(0,0,0,0.35)'
                    : '0 1px 4px rgba(0,0,0,0.35)',
                  zIndex: active ? 10 : 1,
                }}
              >
                {p.num}
              </div>
            </Marker>
          )
        })}

        {selected && (
          <Popup
            longitude={selected.lng!}
            latitude={selected.lat!}
            anchor="top"
            offset={20}
            closeButton={false}
            closeOnClick={false}
            className="ecr-popup"
          >
            <div className="min-w-[180px] max-w-[240px] p-0.5">
              <div
                className="mb-1 inline-block rounded-sm px-1.5 py-0.5 font-ui text-[9px] font-semibold uppercase tracking-[0.14em]"
                style={{ background: STATUS_META[selected.status].color, color: '#fff' }}
              >
                {STATUS_META[selected.status].label}
              </div>
              <div className="font-ui text-[13px] font-bold uppercase leading-tight tracking-[0.03em] text-ecr-charcoal">
                {selected.name}
              </div>
              <div className="mt-0.5 font-body text-[12px] italic text-ecr-charcoal-70">
                {selected.address}
              </div>
              <div className="mt-1 font-ui text-[12px] font-semibold text-ecr-charcoal">
                {formatSf(selected.sf)}
              </div>
              {boxed && (
                <div className="mt-1.5 border-t border-ecr-charcoal-20 pt-1.5 font-ui text-[10px] leading-snug text-ecr-gray-mid">
                  Box = approximate massing, not the real design:{' '}
                  {boxed.stories} {boxed.stories === 1 ? 'story' : 'stories'}
                  {boxed.estimated ? ' (estimated from size)' : ''}
                  {boxed.ofBuildings > 1 ? `, one of ${boxed.ofBuildings} buildings at average size` : ''}.
                </div>
              )}
            </div>
          </Popup>
        )}
      </Map>
    </div>
  )
}

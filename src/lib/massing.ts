import type { Map as MlMap, GeoJSONSource, ExpressionSpecification } from 'maplibre-gl'
import type { Feature, FeatureCollection, Polygon } from 'geojson'
import type { Property } from '../types'
import { STATUS_META } from '../types'

/**
 * See-through "massing" boxes for projects we can't show as a real building:
 * every proposed project, plus a built / under-construction project whose
 * building isn't in the basemap (new, or pin off its footprint).
 *
 * A box is a square centred on the pin: floor area = SF ÷ stories, height =
 * stories × a typical floor height. Stories come from the editor's "Stories"
 * field when set, otherwise an estimate from size and property type. It is a
 * rough guide to scale, not the building's real shape; the popup says so.
 */

export const GHOST_SOURCE = 'pipeline-ghosts'
const GHOST_LAYER = 'pipeline-ghosts'
const GHOST_SELECTED_LAYER = 'pipeline-ghosts-selected'
const GHOST_OUTLINE_LAYER = 'pipeline-ghosts-outline'

// Same rise as the basemap buildings, so boxes grow in step with them.
const RISE_START = 13.4
const RISE_END = 14.8

export interface Massing {
  stories: number
  heightM: number
  /** Floor area of one level (SF) */
  plateSf: number
  /** True when stories is our estimate rather than an editor's figure */
  estimated: boolean
  /** Multi-building projects show one average-sized building */
  ofBuildings: number
}

/** Typical floor plate / height limits used when stories aren't known. */
const PLATE_SF = { office: 25000, medical: 20000 } as const
const MAX_STORIES = { office: 20, officeCbd: 45, medical: 8 } as const
const FLOOR_M = { office: 4.2, medical: 4.3, industrialSingle: 12, industrialMulti: 6 } as const

export function massingFor(p: Property): Massing | null {
  if (!p.sf || p.sf <= 0) return null
  const ofBuildings = p.buildings && p.buildings > 1 ? Math.round(p.buildings) : 1
  const sf = p.sf / ofBuildings
  const given = p.stories && p.stories > 0 ? Math.round(p.stories) : null

  let stories: number
  let floorM: number
  if (p.pipeline === 'industrial') {
    stories = given ?? 1
    floorM = stories === 1 ? FLOOR_M.industrialSingle : FLOOR_M.industrialMulti
  } else {
    const kind = p.pipeline === 'medical' ? 'medical' : 'office'
    const max = kind === 'office' && p.submarket === 'CBD' ? MAX_STORIES.officeCbd : MAX_STORIES[kind]
    stories = given ?? Math.min(max, Math.max(1, Math.round(sf / PLATE_SF[kind])))
    floorM = FLOOR_M[kind]
  }
  return { stories, heightM: stories * floorM, plateSf: sf / stories, estimated: given == null, ofBuildings }
}

/** A square of `plateSf` centred on the pin. */
function square(lng: number, lat: number, plateSf: number): Polygon {
  const half = Math.sqrt(plateSf / 10.7639) / 2
  const dLng = half / (111320 * Math.cos((lat * Math.PI) / 180))
  const dLat = half / 110540
  return {
    type: 'Polygon',
    coordinates: [
      [
        [lng - dLng, lat - dLat],
        [lng + dLng, lat - dLat],
        [lng + dLng, lat + dLat],
        [lng - dLng, lat + dLat],
        [lng - dLng, lat - dLat],
      ],
    ],
  }
}

/**
 * Which projects get a box. Proposed projects always do; `unlitId` adds the
 * selected built / UC project when no basemap building could be lit for it.
 * Several projects often share one pin (e.g. a campus's phases): only one box
 * is drawn per pin — the selected one, else the largest.
 */
export function ghostsFor(props: Property[], selectedId: string | null, unlitId: string | null): FeatureCollection {
  const byPin = new Map<string, Property[]>()
  for (const p of props) {
    if (p.lat == null || p.lng == null) continue
    if (p.status !== 'proposed' && p.id !== unlitId) continue
    const key = `${p.lat.toFixed(6)},${p.lng.toFixed(6)}`
    byPin.set(key, [...(byPin.get(key) ?? []), p])
  }
  const features: Feature<Polygon>[] = []
  for (const group of byPin.values()) {
    const p = group.find((g) => g.id === selectedId) ?? group.reduce((a, b) => (b.sf > a.sf ? b : a))
    const m = massingFor(p)
    if (!m) continue
    features.push({
      type: 'Feature',
      id: p.id,
      geometry: square(p.lng!, p.lat!, m.plateSf),
      properties: { pid: p.id, h: m.heightM, color: STATUS_META[p.status].color, sel: p.id === selectedId },
    })
  }
  return { type: 'FeatureCollection', features }
}

export function addGhostLayers(map: MlMap) {
  if (map.getSource(GHOST_SOURCE)) return
  map.addSource(GHOST_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } })
  const firstSymbol = map.getStyle().layers.find((l) => l.type === 'symbol')?.id
  const height: ExpressionSpecification = ['interpolate', ['linear'], ['zoom'], RISE_START, 0, RISE_END, ['get', 'h']]
  const isSel: ExpressionSpecification = ['==', ['get', 'sel'], true]

  map.addLayer(
    {
      id: GHOST_OUTLINE_LAYER,
      type: 'line',
      source: GHOST_SOURCE,
      minzoom: 13,
      paint: {
        'line-color': ['get', 'color'],
        'line-width': ['case', isSel, 2, 1.2],
        'line-dasharray': [2, 1.5],
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 13, 0, 13.6, 0.9],
      },
    },
    firstSymbol,
  )
  // Fill-extrusion opacity is per layer, so the selected box gets its own layer.
  map.addLayer(
    {
      id: GHOST_LAYER,
      type: 'fill-extrusion',
      source: GHOST_SOURCE,
      minzoom: 13,
      filter: ['!', isSel],
      paint: {
        'fill-extrusion-color': ['get', 'color'],
        'fill-extrusion-height': height,
        'fill-extrusion-opacity': ['interpolate', ['linear'], ['zoom'], 13, 0, 13.6, 0.22],
        'fill-extrusion-vertical-gradient': false,
      },
    },
    firstSymbol,
  )
  map.addLayer(
    {
      id: GHOST_SELECTED_LAYER,
      type: 'fill-extrusion',
      source: GHOST_SOURCE,
      minzoom: 13,
      filter: isSel,
      paint: {
        'fill-extrusion-color': ['get', 'color'],
        'fill-extrusion-height': height,
        'fill-extrusion-opacity': ['interpolate', ['linear'], ['zoom'], 13, 0, 13.6, 0.45],
        'fill-extrusion-vertical-gradient': false,
      },
    },
    firstSymbol,
  )
}

export function setGhosts(map: MlMap, data: FeatureCollection) {
  const src = map.getSource(GHOST_SOURCE) as GeoJSONSource | undefined
  src?.setData(data)
}

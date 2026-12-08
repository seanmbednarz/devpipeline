import type { Map as MlMap, MapGeoJSONFeature, ExpressionSpecification } from 'maplibre-gl'

/**
 * 3D buildings + auto-tilt for the pipeline map.
 *
 * Building footprints and heights come from the basemap's own vector tiles
 * (CARTO/Protomaps `buildings`, or Mapbox `building` when a token is set), so
 * there is no extra data to host. Heights are OpenStreetMap's; buildings with
 * no recorded height get a low default.
 *
 * The selected project's building is lit in its status color through feature
 * state on that same layer (no second shape drawn on top, so no flicker).
 */

export const BUILDINGS_3D_LAYER = 'pipeline-3d-buildings'
const DEFAULT_HEIGHT = 6 // metres, for footprints with no height in OSM
const RISE_START = 13.4 // buildings grow from flat here…
const RISE_END = 14.8 // …to full height here

interface BuildingSource {
  source: string
  sourceLayer: string
}

let found: BuildingSource | null = null

/** Pitch follows zoom: flat at metro scale, tilting to 52° up close. */
export function pitchForZoom(zoom: number): number {
  const t = Math.min(1, Math.max(0, (zoom - 12.6) / 2.6))
  const eased = t * t * (3 - 2 * t)
  return 52 * eased
}

/** Add the extruded building layer, replacing the basemap's flat footprints. */
export function add3dBuildings(map: MlMap): BuildingSource | null {
  const style = map.getStyle()
  const flat = style.layers.filter(
    (l) =>
      l.type === 'fill' &&
      'source-layer' in l &&
      (l['source-layer'] === 'buildings' || l['source-layer'] === 'building'),
  )
  if (flat.length === 0) return null
  const first = flat[0] as { source: string; 'source-layer': string; filter?: unknown }
  found = { source: first.source, sourceLayer: first['source-layer'] }

  if (!map.getLayer(BUILDINGS_3D_LAYER)) {
    // Keep labels above the buildings: insert below the first symbol layer.
    const firstSymbol = style.layers.find((l) => l.type === 'symbol')?.id
    const height: ExpressionSpecification = ['coalesce', ['get', 'height'], DEFAULT_HEIGHT]
    const base: ExpressionSpecification = ['coalesce', ['get', 'min_height'], 0]
    map.addLayer(
      {
        id: BUILDINGS_3D_LAYER,
        type: 'fill-extrusion',
        source: found.source,
        'source-layer': found.sourceLayer,
        minzoom: 13,
        ...(first.filter ? { filter: first.filter as never } : {}),
        paint: {
          'fill-extrusion-color': [
            'case',
            ['boolean', ['feature-state', 'selected'], false],
            ['coalesce', ['feature-state', 'color'], '#D6001C'],
            ['interpolate', ['linear'], height, 4, '#e4e4e2', 40, '#d9dad8', 120, '#cbcdcb', 300, '#bcbfbe'],
          ],
          'fill-extrusion-height': ['interpolate', ['linear'], ['zoom'], RISE_START, 0, RISE_END, height],
          'fill-extrusion-base': ['interpolate', ['linear'], ['zoom'], RISE_START, 0, RISE_END, base],
          'fill-extrusion-opacity': ['interpolate', ['linear'], ['zoom'], 13, 0, 13.6, 0.92],
          'fill-extrusion-vertical-gradient': true,
        },
      },
      firstSymbol,
    )
  }
  // The extrusions replace the flat footprints (which would show through as a grid).
  for (const l of flat) map.setLayoutProperty(l.id, 'visibility', 'none')
  return found
}

// ── Finding the building under a pin ─────────────────────────────────────────

type Ring = number[][]

function inRing(x: number, y: number, ring: Ring): boolean {
  let inside = false
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i]
    const [xj, yj] = ring[j]
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function polygons(f: MapGeoJSONFeature): Ring[][] {
  const g = f.geometry
  if (g.type === 'Polygon') return [g.coordinates as Ring[]]
  if (g.type === 'MultiPolygon') return g.coordinates as Ring[][]
  return []
}

/** Distance in metres from a point to a polygon's outline (0 if inside). */
function distanceM(lng: number, lat: number, polys: Ring[][]): number {
  const kx = 111320 * Math.cos((lat * Math.PI) / 180)
  const ky = 110540
  let best = Infinity
  for (const poly of polys) {
    if (inRing(lng, lat, poly[0]) && !poly.slice(1).some((h) => inRing(lng, lat, h))) return 0
    const ring = poly[0]
    for (let i = 0; i < ring.length - 1; i++) {
      const ax = (ring[i][0] - lng) * kx
      const ay = (ring[i][1] - lat) * ky
      const bx = (ring[i + 1][0] - lng) * kx
      const by = (ring[i + 1][1] - lat) * ky
      const dx = bx - ax
      const dy = by - ay
      const len = dx * dx + dy * dy
      const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0
      best = Math.min(best, Math.hypot(ax + t * dx, ay + t * dy))
    }
  }
  return best
}

/** Footprint area in square feet (shoelace, local metres around the pin). */
function areaSqft(lng: number, lat: number, polys: Ring[][]): number {
  const kx = 111320 * Math.cos((lat * Math.PI) / 180)
  const ky = 110540
  let m2 = 0
  for (const poly of polys) {
    poly.forEach((ring, k) => {
      let s = 0
      for (let i = 0; i < ring.length - 1; i++) {
        s += (ring[i][0] - lng) * kx * ((ring[i + 1][1] - lat) * ky) - (ring[i + 1][0] - lng) * kx * ((ring[i][1] - lat) * ky)
      }
      m2 += (k === 0 ? 1 : -1) * Math.abs(s / 2)
    })
  }
  return m2 * 10.7639
}

/**
 * The basemap building that is this project, or null when we can't be sure.
 *
 * A building counts if the pin is inside it or within `maxM` metres of it (pins
 * are often geocoded to the street edge of a lot), AND it is big enough to be
 * the project: footprint × floors (from its OSM height, else 1) must reach at
 * least 40% of the project's SF. That keeps a pin next to a shed or a house from
 * lighting the wrong building; a missing highlight beats a wrong one.
 */
export function buildingIdAt(
  map: MlMap,
  lng: number,
  lat: number,
  sf: number,
  maxM: number,
): string | number | null {
  if (!found || !map.getSource(found.source)) return null
  // A building crossing tile edges comes back in pieces that share an id.
  const byId = new Map<string | number, { d: number; area: number; height: number | null }>()
  for (const f of map.querySourceFeatures(found.source, { sourceLayer: found.sourceLayer })) {
    if (f.id == null) continue
    const polys = polygons(f)
    const d = distanceM(lng, lat, polys)
    const h = typeof f.properties?.height === 'number' ? (f.properties.height as number) : null
    const cur = byId.get(f.id)
    if (cur) {
      cur.d = Math.min(cur.d, d)
      cur.area += areaSqft(lng, lat, polys)
    } else byId.set(f.id, { d, area: areaSqft(lng, lat, polys), height: h })
  }
  let bestId: string | number | null = null
  let bestD = Infinity
  for (const [id, b] of byId) {
    if (b.d > maxM || b.d >= bestD) continue
    const floors = b.height ? Math.max(1, Math.round(b.height / 4)) : 1
    if (sf > 0 && (b.area * floors) / sf < 0.4) continue
    bestD = b.d
    bestId = id
  }
  return bestId
}

/** Light one building (by id) in a color; pass null to clear. */
export function setSelectedBuilding(
  map: MlMap,
  prev: string | number | null,
  next: string | number | null,
  color: string,
) {
  if (!found) return
  const key = { source: found.source, sourceLayer: found.sourceLayer }
  if (prev != null && prev !== next) map.removeFeatureState({ ...key, id: prev })
  if (next != null) map.setFeatureState({ ...key, id: next }, { selected: true, color })
}

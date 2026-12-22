import { MAP_TILE_ORIGIN } from '@app/protocol';
import * as L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { useLayoutEffect, useRef } from 'react';
import { useAppTheme } from '../../../../ui/use-app-theme';
import type { RichViewProps } from '../RichBlock';
import { parseGeoJson, type GeoFeature } from './geojson';

/**
 * Address of one map tile: OpenStreetMap's standard tile layer, the one
 * place tiles come from (`MAP_TILE_ORIGIN`, which the application's policy
 * allows). Nothing of a document reaches it but the three numbers of a tile
 * the map computes from the geometry's place: OpenStreetMap learns which
 * area a reader looks at (and the application's origin, as with any web map).
 *
 * @param zoom - Zoom level.
 * @param column - Tile column, wrapped around the world.
 * @param row - Tile row.
 * @returns The address, or null outside the world.
 */
export function mapTileUrl(zoom: number, column: number, row: number): string | null {
  const side = 2 ** zoom;
  if (
    !Number.isInteger(zoom) ||
    zoom < 0 ||
    zoom > 19 ||
    !Number.isInteger(row) ||
    row < 0 ||
    row >= side
  )
    return null;
  if (!Number.isInteger(column)) return null;
  const wrapped = ((column % side) + side) % side;
  return `${MAP_TILE_ORIGIN}/${String(zoom)}/${String(wrapped)}/${String(row)}.png`;
}

/** Credit OpenStreetMap's licence asks for, shown on the map. */
const MAP_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors';

/**
 * The tile layer: an image per tile, and nothing else. (The library's own
 * tile layer swaps a tile it drops for an inline `data:` image, which the
 * application's policy refuses.)
 */
const TileImages = L.GridLayer.extend({
  createTile(coords: L.Coords, done: L.DoneCallback): HTMLElement {
    const tile = document.createElement('img');
    tile.alt = '';
    tile.setAttribute('role', 'presentation');
    const url = mapTileUrl(coords.z, coords.x, coords.y);
    if (url === null) {
      done(undefined, tile);
      return tile;
    }
    tile.onload = () => {
      done(undefined, tile);
    };
    tile.onerror = () => {
      // No tile (no network, or a policy without the tile host): the surface shows.
      tile.style.visibility = 'hidden';
      done(new Error('tile not loaded'), tile);
    };
    tile.src = url;
    return tile;
  },
}) as new (options: L.GridLayerOptions) => L.GridLayer;

// A feature's properties as a tooltip built from text nodes: no markup of the document's.
function tooltipOf(feature: GeoFeature): HTMLElement | null {
  const entries = Object.entries(feature.properties);
  if (entries.length === 0) return null;
  const list = document.createElement('div');
  for (const [name, value] of entries) {
    const line = document.createElement('div');
    const label = document.createElement('strong');
    label.textContent = `${name}: `;
    line.append(label, value);
    list.append(line);
  }
  return list;
}

/**
 * A GeoJSON geometry on a map, as the view of a `RichBlock`.
 *
 * @remarks
 * The geometry is drawn as vectors by the application itself; only the
 * background tiles come from the one tile host ({@link mapTileUrl}). When they cannot be
 * loaded (an installation without Internet access, or a
 * Content-Security-Policy that does not list the tile host), the geometry
 * shows on the plain surface colour. The wheel zooms only once the map has
 * focus, so that scrolling the page does not get caught.
 *
 * @param props - The GeoJSON source and the state callback.
 * @returns The map.
 */
export default function GeoJsonView({ source, onState }: RichViewProps) {
  const container = useRef<HTMLDivElement>(null);
  const theme = useAppTheme();
  useLayoutEffect(() => {
    const element = container.current;
    const data = parseGeoJson(source);
    if (element === null || data === null) {
      onState('failed');
      return;
    }
    const still =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const stroke = getComputedStyle(element).getPropertyValue('--color-blue').trim() || '#3b82f6';
    let map: L.Map;
    try {
      map = L.map(element, {
        scrollWheelZoom: false,
        zoomAnimation: !still,
        // Tiles appear as they load: no fade to wait for.
        fadeAnimation: false,
        markerZoomAnimation: !still,
      });
      map.attributionControl.setPrefix(false);
      new TileImages({ attribution: MAP_ATTRIBUTION, maxZoom: 19 }).addTo(map);
      const layer = L.geoJSON(data, {
        style: { color: stroke, weight: 2, fillOpacity: 0.2 },
        pointToLayer: (_feature, position) =>
          L.circleMarker(position, { radius: 6, color: stroke, weight: 2, fillOpacity: 0.6 }),
        onEachFeature: (feature, shape) => {
          const tooltip = tooltipOf(feature as unknown as GeoFeature);
          if (tooltip !== null) shape.bindTooltip(tooltip);
        },
      }).addTo(map);
      const bounds = layer.getBounds();
      if (bounds.isValid()) {
        map.fitBounds(bounds, { padding: [24, 24], maxZoom: 13, animate: false });
      } else {
        map.setView([0, 0], 1, { animate: false });
      }
    } catch {
      // No layout to draw in, or a geometry the library refuses: the source stays.
      onState('failed');
      return;
    }
    const drawn = map;
    const zoomOnFocus = (): void => {
      drawn.scrollWheelZoom.enable();
    };
    const releaseWheel = (): void => {
      drawn.scrollWheelZoom.disable();
    };
    element.addEventListener('focusin', zoomOnFocus);
    element.addEventListener('focusout', releaseWheel);
    onState('ready');
    return () => {
      element.removeEventListener('focusin', zoomOnFocus);
      element.removeEventListener('focusout', releaseWheel);
      drawn.remove();
    };
  }, [source, onState, theme]);
  return (
    <div
      ref={container}
      role="group"
      aria-label="Map of the GeoJSON geometry"
      // Leaflet paints its own light grey: the surface token instead, behind the tiles.
      className="isolate h-[360px] w-full overflow-hidden rounded-card border border-line bg-surface-2! mobile:h-[280px]"
    />
  );
}

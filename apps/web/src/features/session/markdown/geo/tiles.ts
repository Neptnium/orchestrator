import { MAP_TILE_ORIGIN } from '@app/protocol';

/**
 * Address of one map tile: OpenStreetMap's standard tile layer, the one
 * place tiles come from (`MAP_TILE_ORIGIN`, which the application's policy
 * allows). Nothing of a document reaches it but the three numbers of a tile
 * the map computes from the geometry's place: OpenStreetMap learns which
 * area a reader looks at, and the application's origin (its tile policy
 * asks for a referrer; see {@link tileImage}).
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

/**
 * The image element of one map tile.
 *
 * @param url - Address from {@link mapTileUrl}; null outside the world (an empty tile).
 * @param done - Called once with the element and whether its image loaded.
 * @returns The element, for the map to place.
 */
export function tileImage(
  url: string | null,
  done: (tile: HTMLImageElement, loaded: boolean) => void,
): HTMLImageElement {
  const tile = document.createElement('img');
  tile.alt = '';
  tile.setAttribute('role', 'presentation');
  if (url === null) {
    done(tile, true);
    return tile;
  }
  // OpenStreetMap's tile policy asks a browser for a referrer. The
  // application's pages send none across origins (`Referrer-Policy:
  // same-origin`), so this image says its own: the origin, never the path.
  tile.setAttribute('referrerpolicy', 'strict-origin');
  tile.onload = () => {
    done(tile, true);
  };
  tile.onerror = () => {
    // No tile (no network, or a policy without the tile host): the surface shows.
    tile.style.visibility = 'hidden';
    done(tile, false);
  };
  tile.src = url;
  return tile;
}

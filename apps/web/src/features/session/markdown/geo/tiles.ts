import { MAP_TILE_ORIGIN } from '@app/protocol';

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

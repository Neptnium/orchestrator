/** Most positions (coordinate pairs) drawn on one map. */
export const MAX_GEO_POSITIONS = 50_000;
/** Most features of one map. */
export const MAX_GEO_FEATURES = 5000;
/** Deepest nesting of geometry collections. */
const MAX_DEPTH = 8;
/** Most properties of a feature shown in its tooltip, and the longest value. */
const MAX_PROPERTIES = 12;
const MAX_PROPERTY_LENGTH = 200;

/** A longitude and latitude, in degrees. */
export type GeoPosition = [number, number];

/** A geometry, with nothing but what a map draws. */
export type GeoGeometry =
  | { type: 'Point'; coordinates: GeoPosition }
  | { type: 'MultiPoint' | 'LineString'; coordinates: GeoPosition[] }
  | { type: 'MultiLineString' | 'Polygon'; coordinates: GeoPosition[][] }
  | { type: 'MultiPolygon'; coordinates: GeoPosition[][][] }
  | { type: 'GeometryCollection'; geometries: GeoGeometry[] };

/** A feature: a geometry and the properties shown when it is pointed at. */
export interface GeoFeature {
  type: 'Feature';
  geometry: GeoGeometry;
  /** Scalar properties only, as display text. */
  properties: Record<string, string>;
}

/** What a map draws. */
export interface GeoFeatureCollection {
  type: 'FeatureCollection';
  features: GeoFeature[];
}

/** Thrown inside the reader when the source is not drawable. */
class Refused extends Error {}

interface Budget {
  positions: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function position(value: unknown, budget: Budget): GeoPosition {
  if (!Array.isArray(value) || value.length < 2) throw new Refused();
  const [longitude, latitude] = value as unknown[];
  if (
    typeof longitude !== 'number' ||
    typeof latitude !== 'number' ||
    !Number.isFinite(longitude) ||
    !Number.isFinite(latitude) ||
    Math.abs(latitude) > 90 ||
    Math.abs(longitude) > 360
  )
    throw new Refused();
  budget.positions += 1;
  if (budget.positions > MAX_GEO_POSITIONS) throw new Refused();
  return [longitude, latitude];
}

function list<T>(value: unknown, item: (entry: unknown) => T): T[] {
  if (!Array.isArray(value)) throw new Refused();
  return value.map(item);
}

function geometry(value: unknown, budget: Budget, depth: number): GeoGeometry {
  if (!isRecord(value) || depth > MAX_DEPTH) throw new Refused();
  const point = (entry: unknown): GeoPosition => position(entry, budget);
  const line = (entry: unknown): GeoPosition[] => list(entry, point);
  const rings = (entry: unknown): GeoPosition[][] => list(entry, line);
  switch (value.type) {
    case 'Point':
      return { type: 'Point', coordinates: point(value.coordinates) };
    case 'MultiPoint':
    case 'LineString':
      return { type: value.type, coordinates: line(value.coordinates) };
    case 'MultiLineString':
    case 'Polygon':
      return { type: value.type, coordinates: rings(value.coordinates) };
    case 'MultiPolygon':
      return { type: 'MultiPolygon', coordinates: list(value.coordinates, rings) };
    case 'GeometryCollection':
      return {
        type: 'GeometryCollection',
        geometries: list(value.geometries, (entry) => geometry(entry, budget, depth + 1)),
      };
    default:
      throw new Refused();
  }
}

function properties(value: unknown): Record<string, string> {
  const shown: Record<string, string> = {};
  if (!isRecord(value)) return shown;
  for (const [name, entry] of Object.entries(value).slice(0, MAX_PROPERTIES)) {
    if (typeof entry !== 'string' && typeof entry !== 'number' && typeof entry !== 'boolean')
      continue;
    shown[name.slice(0, MAX_PROPERTY_LENGTH)] = String(entry).slice(0, MAX_PROPERTY_LENGTH);
  }
  return shown;
}

function feature(value: unknown, budget: Budget): GeoFeature | null {
  if (!isRecord(value) || value.type !== 'Feature') throw new Refused();
  // A feature may have no geometry: nothing to draw.
  if (value.geometry === null || value.geometry === undefined) return null;
  return {
    type: 'Feature',
    geometry: geometry(value.geometry, budget, 0),
    properties: properties(value.properties),
  };
}

/**
 * Reads a GeoJSON text into a clean feature collection for the map.
 *
 * @remarks
 * The text comes from a document: it is parsed as JSON, then copied field
 * by field into a new object that holds geometry and scalar properties
 * only. A position that is not two finite numbers within the globe, an
 * unknown type, more than {@link MAX_GEO_POSITIONS} positions or
 * {@link MAX_GEO_FEATURES} features, or nesting deeper than eight
 * collections refuses the whole text: the block then stays its source.
 *
 * @param source - Text of a `geojson` code block.
 * @returns The collection, or null when the text is not drawable GeoJSON.
 */
export function parseGeoJson(source: string): GeoFeatureCollection | null {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return null;
  }
  const budget: Budget = { positions: 0 };
  try {
    if (!isRecord(value)) return null;
    let features: (GeoFeature | null)[];
    if (value.type === 'FeatureCollection') {
      if (!Array.isArray(value.features) || value.features.length > MAX_GEO_FEATURES) return null;
      features = value.features.map((entry) => feature(entry, budget));
    } else if (value.type === 'Feature') {
      features = [feature(value, budget)];
    } else {
      features = [{ type: 'Feature', geometry: geometry(value, budget, 0), properties: {} }];
    }
    const drawn = features.filter((entry) => entry !== null);
    return budget.positions === 0 ? null : { type: 'FeatureCollection', features: drawn };
  } catch {
    // Refused, or anything else unexpected in a hostile text: nothing is drawn.
    return null;
  }
}

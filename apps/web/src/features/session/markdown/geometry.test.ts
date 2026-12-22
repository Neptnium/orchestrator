import { describe, expect, it } from 'vitest';
import { MAP_TILE_ORIGIN } from '@app/protocol';
import { MAX_GEO_FEATURES, MAX_GEO_POSITIONS, parseGeoJson } from './geo/geojson';
import { mapTileUrl } from './geo/tiles';
import { MAX_STL_TRIANGLES, parseAsciiStl } from './stl/stl';

const PARIS = {
  type: 'FeatureCollection',
  features: [
    {
      type: 'Feature',
      properties: { name: 'Paris' },
      geometry: { type: 'Point', coordinates: [2.3522, 48.8566] },
    },
  ],
};

describe('GeoJSON reader', () => {
  it('reads a feature collection into geometry and scalar properties', () => {
    expect(parseGeoJson(JSON.stringify(PARIS))).toEqual({
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { name: 'Paris' },
          geometry: { type: 'Point', coordinates: [2.3522, 48.8566] },
        },
      ],
    });
  });

  it('reads a bare feature, a bare geometry and a collection of geometries', () => {
    const line = {
      type: 'LineString',
      coordinates: [
        [0, 0],
        [1, 1, 250],
      ],
    };
    expect(parseGeoJson(JSON.stringify(line))?.features[0]?.geometry).toEqual({
      type: 'LineString',
      // Altitude is dropped: a map draws two dimensions.
      coordinates: [
        [0, 0],
        [1, 1],
      ],
    });
    const collection = {
      type: 'GeometryCollection',
      geometries: [line, PARIS.features[0]?.geometry],
    };
    expect(
      parseGeoJson(JSON.stringify({ type: 'Feature', geometry: collection }))?.features,
    ).toHaveLength(1);
  });

  it('copies nothing but geometry and scalar properties out of the document', () => {
    const hostile = {
      type: 'Feature',
      __proto__: { polluted: true },
      constructor: { prototype: { polluted: true } },
      onEachFeature: 'alert(1)',
      style: { color: 'url(https://evil.example)' },
      properties: {
        name: '<img src=x onerror=alert(1)>',
        nested: { deep: true },
        list: [1, 2],
        count: 3,
        long: 'x'.repeat(5000),
      },
      geometry: { type: 'Point', coordinates: [0, 0], onclick: 'alert(1)', crs: { evil: true } },
    };
    const parsed = parseGeoJson(JSON.stringify(hostile));
    expect(parsed?.features[0]).toEqual({
      type: 'Feature',
      // Markup stays the text it is; the map writes it with text nodes.
      properties: { name: '<img src=x onerror=alert(1)>', count: '3', long: 'x'.repeat(200) },
      geometry: { type: 'Point', coordinates: [0, 0] },
    });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('refuses what is not drawable GeoJSON', () => {
    for (const source of [
      'not json',
      '',
      '42',
      '[]',
      'null',
      '{"type":"Topology","objects":{}}',
      '{"type":"Point","coordinates":["2","48"]}',
      '{"type":"Point","coordinates":[2]}',
      '{"type":"Point","coordinates":[2,91]}',
      '{"type":"Point","coordinates":[1e999,0]}',
      '{"type":"Point","coordinates":[null,0]}',
      '{"type":"LineString","coordinates":"0,0 1,1"}',
      '{"type":"Feature","geometry":{"type":"Circle","coordinates":[0,0]}}',
      '{"type":"FeatureCollection","features":{}}',
      '{"type":"FeatureCollection","features":[]}',
      '{"type":"FeatureCollection","features":[{"type":"Feature","geometry":null}]}',
    ]) {
      expect(parseGeoJson(source), source).toBeNull();
    }
  });

  it('bounds positions, features and nesting', () => {
    const line = (count: number): string =>
      JSON.stringify({
        type: 'LineString',
        coordinates: Array.from({ length: count }, (_, index) => [index % 180, index % 90]),
      });
    expect(parseGeoJson(line(MAX_GEO_POSITIONS))).not.toBeNull();
    expect(parseGeoJson(line(MAX_GEO_POSITIONS + 1))).toBeNull();

    const features = (count: number): string =>
      JSON.stringify({
        type: 'FeatureCollection',
        features: Array.from({ length: count }, () => PARIS.features[0]),
      });
    expect(parseGeoJson(features(MAX_GEO_FEATURES))).not.toBeNull();
    expect(parseGeoJson(features(MAX_GEO_FEATURES + 1))).toBeNull();

    let nested: unknown = { type: 'Point', coordinates: [0, 0] };
    for (let depth = 0; depth < 12; depth += 1) {
      nested = { type: 'GeometryCollection', geometries: [nested] };
    }
    expect(parseGeoJson(JSON.stringify(nested))).toBeNull();
  });
});

const PYRAMID = `solid pyramide
  facet normal 0 0 -1
    outer loop
      vertex 0 0 0
      vertex 0 1 0
      vertex 1 0 0
    endloop
  endfacet
  facet normal 0.577 0.577 0.577
    outer loop
      vertex 1 0 0
      vertex 0 1 0
      vertex 0 0 1e0
    endloop
  endfacet
endsolid pyramide`;

describe('ASCII STL reader', () => {
  it('reads the vertices three by three', () => {
    const mesh = parseAsciiStl(PYRAMID);
    expect(mesh?.triangles).toBe(2);
    expect(Array.from(mesh?.positions ?? [])).toEqual([
      0, 0, 0, 0, 1, 0, 1, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1,
    ]);
  });

  it('refuses what is not a drawable ASCII STL', () => {
    const facet = (vertex: string): string =>
      `solid x\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\n${vertex}\nendloop\nendfacet\nendsolid x`;
    for (const source of [
      '',
      'not an stl',
      'solid empty\nendsolid empty',
      // A binary STL pasted as text, or a file that is not STL at all.
      '\u0000\u0001binary',
      facet('vertex 0 NaN 0'),
      facet('vertex 0 Infinity 0'),
      facet('vertex 0 1e999 0'),
      facet('vertex 0 1e10 0'),
      facet('vertex 0 abc 0'),
      facet('vertex 0 1'),
      // Two vertices only: not a triangle.
      'solid x\nvertex 0 0 0\nvertex 1 0 0\nendsolid x',
    ]) {
      expect(parseAsciiStl(source), JSON.stringify(source.slice(0, 40))).toBeNull();
    }
  });

  it('bounds the number of triangles', () => {
    const triangle = 'vertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\n';
    expect(parseAsciiStl(`solid x\n${triangle.repeat(1000)}endsolid x`)?.triangles).toBe(1000);
    expect(
      parseAsciiStl(`solid x\n${triangle.repeat(MAX_STL_TRIANGLES + 1)}endsolid x`),
    ).toBeNull();
  });

  it('reads in time that grows with the length only', () => {
    const started = performance.now();
    // Made to make a careless pattern backtrack: keywords, long blanks, no numbers.
    expect(parseAsciiStl(`solid x\n${`vertex${' '.repeat(2000)}\n`.repeat(2000)}`)).toBeNull();
    expect(parseAsciiStl(`solid x\n${'vertex 1 '.repeat(200_000)}`)).toBeNull();
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe('map tiles', () => {
  it('come from the one tile host, by three numbers and nothing else', () => {
    expect(MAP_TILE_ORIGIN).toBe('https://tile.openstreetmap.org');
    expect(mapTileUrl(13, 4149, 2817)).toBe('https://tile.openstreetmap.org/13/4149/2817.png');
    // Around the world: the column wraps.
    expect(mapTileUrl(2, 5, 1)).toBe('https://tile.openstreetmap.org/2/1/1.png');
    expect(mapTileUrl(2, -1, 1)).toBe('https://tile.openstreetmap.org/2/3/1.png');
  });

  it('gives no address for what is not a tile of the world', () => {
    for (const [zoom, column, row] of [
      [2, 0, 4],
      [2, 0, -1],
      [20, 0, 0],
      [-1, 0, 0],
      [1.5, 0, 0],
      [2, 0.5, 0],
      [2, Number.NaN, 0],
      [2, 0, Number.POSITIVE_INFINITY],
    ] as const) {
      expect(
        mapTileUrl(zoom, column, row),
        `${String(zoom)}/${String(column)}/${String(row)}`,
      ).toBeNull();
    }
  });
});

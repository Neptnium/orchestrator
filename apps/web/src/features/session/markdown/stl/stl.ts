/** Most triangles of one model. */
export const MAX_STL_TRIANGLES = 100_000;
/** Largest coordinate accepted, either side of zero. */
const MAX_COORDINATE = 1e9;

/** A triangle mesh read from an STL text. */
export interface StlMesh {
  /** Nine numbers per triangle: three vertices of x, y and z. */
  positions: Float32Array;
  /** Number of triangles. */
  triangles: number;
}

/** One `vertex x y z` line. Two disjoint character classes in turn: linear time. */
const VERTEX = /\bvertex[ \t]+(\S+)[ \t]+(\S+)[ \t]+(\S+)/g;

/**
 * Reads an ASCII STL text (`solid ... endsolid`) into a triangle mesh.
 *
 * @remarks
 * The text comes from a document, so the reader is its own and small: it
 * takes the `vertex` lines three by three and ignores everything else (the
 * written normals are recomputed when drawing). It refuses, by returning
 * null, a text that does not start with `solid`, has no complete triangle,
 * a number of vertices that is not a multiple of three, more than
 * {@link MAX_STL_TRIANGLES} triangles, or a coordinate that is not a finite
 * number of reasonable size. One pass, no nested repetition: time grows
 * with the length of the text only.
 *
 * @param source - Text of an `stl` code block.
 * @returns The mesh, or null when the text is not a drawable ASCII STL.
 */
export function parseAsciiStl(source: string): StlMesh | null {
  if (!/^\s*solid\b/.test(source)) return null;
  const values: number[] = [];
  for (const match of source.matchAll(VERTEX)) {
    for (const text of match.slice(1, 4)) {
      const value = Number(text);
      if (!Number.isFinite(value) || Math.abs(value) > MAX_COORDINATE) return null;
      values.push(value);
    }
    if (values.length > MAX_STL_TRIANGLES * 9) return null;
  }
  if (values.length === 0 || values.length % 9 !== 0) return null;
  return { positions: Float32Array.from(values), triangles: values.length / 9 };
}

/*
 * The remote places the application's pages may load content from: constants,
 * never configuration, never content. The Content-Security-Policy
 * (`content-security-policy.ts`) lists exactly these, and the renderer
 * checks an address against the same lists before it draws anything.
 */

/**
 * The one host map tiles come from: OpenStreetMap's standard tile layer.
 * The map of a GeoJSON block asks it for the tiles around the geometry.
 */
export const MAP_TILE_ORIGIN = 'https://tile.openstreetmap.org';

/**
 * Where an image of a provider document may load from: the places GitHub's
 * own rendering serves the images of a body from. Each is a host of GitHub
 * (or a path of one): nobody else reads what they are asked, so an address
 * cannot carry a secret to a third party through them.
 */
export const PROVIDER_IMAGE_SOURCES = [
  // GitHub's image proxy: every third-party image of a body is rewritten to
  // it, with an address GitHub signs. The reader never reaches the image's host.
  'https://camo.githubusercontent.com',
  // Uploads of a private repository: GitHub's rendering signs each address
  // for five minutes.
  'https://private-user-images.githubusercontent.com',
  // Uploads made before 2023, which bodies still hold.
  'https://user-images.githubusercontent.com',
  // Uploads since then, as bodies write them...
  'https://github.com/user-attachments/',
  // ...and the store GitHub redirects that address to for a public repository.
  'https://github-production-user-asset-6210df.s3.amazonaws.com',
] as const;

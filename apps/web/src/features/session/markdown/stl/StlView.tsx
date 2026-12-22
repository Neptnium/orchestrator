import { useLayoutEffect, useRef } from 'react';
import {
  AmbientLight,
  BufferAttribute,
  BufferGeometry,
  Color,
  DirectionalLight,
  DoubleSide,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  Sphere,
  WebGLRenderer,
} from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { useAppTheme } from '../../../../ui/use-app-theme';
import type { RichViewProps } from '../RichBlock';
import { parseAsciiStl } from './stl';

/** Height of the view, in pixels. */
const VIEW_HEIGHT = 360;

/**
 * An STL model in an interactive 3D view (drag to turn, wheel or pinch to
 * zoom once it has focus), as the view of a `RichBlock`.
 *
 * @remarks
 * Drawn with WebGL from the mesh `parseAsciiStl` read: three.js gets
 * numbers, never the document's text, and nothing is fetched. A frame is
 * drawn only when the view changes (no animation loop). Without WebGL the
 * view reports a failure and the block shows the source. The scene and its
 * WebGL context are released when the view goes away.
 *
 * @param props - The STL source and the state callback.
 * @returns The canvas.
 */
export default function StlView({ source, onState }: RichViewProps) {
  const container = useRef<HTMLDivElement>(null);
  const theme = useAppTheme();
  useLayoutEffect(() => {
    const element = container.current;
    const mesh = parseAsciiStl(source);
    if (element === null || mesh === null) {
      onState('failed');
      return;
    }
    let renderer: WebGLRenderer;
    try {
      renderer = new WebGLRenderer({ antialias: true, alpha: true });
    } catch {
      onState('failed');
      return;
    }
    const tokens = getComputedStyle(element);
    const token = (name: string, fallback: string): string =>
      tokens.getPropertyValue(name).trim() || fallback;

    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(mesh.positions, 3));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    const sphere = geometry.boundingSphere ?? new Sphere();
    const radius = Math.max(sphere.radius, 1e-6);
    const material = new MeshStandardMaterial({
      color: new Color(token('--color-blue', '#60a5fa')),
      flatShading: true,
      side: DoubleSide,
      roughness: 0.75,
      metalness: 0.05,
    });
    const model = new Mesh(geometry, material);
    // STL is Z up, the view is Y up.
    model.rotation.x = -Math.PI / 2;

    const scene = new Scene();
    scene.add(model);
    scene.add(new AmbientLight(0xffffff, 1.1));
    const key = new DirectionalLight(0xffffff, 2.2);
    key.position.set(1, 1.5, 2);
    scene.add(key);

    const camera = new PerspectiveCamera(40, 1, radius / 100, radius * 100);
    const center = sphere.center.clone().applyEuler(model.rotation);
    camera.position.set(
      center.x + radius * 1.7,
      center.y + radius * 1.3,
      center.z + radius * 2.2,
    );

    const canvas = renderer.domElement;
    canvas.tabIndex = 0;
    canvas.setAttribute('role', 'img');
    canvas.setAttribute(
      'aria-label',
      `3D model, ${String(mesh.triangles)} triangles. Drag to turn it; focus it to zoom with the wheel.`,
    );
    canvas.className = 'block size-full rounded-card';
    element.append(canvas);

    const controls = new OrbitControls(camera, canvas);
    controls.target.copy(center);
    controls.enableDamping = false;
    controls.enableZoom = false;
    controls.update();

    const draw = (): void => {
      renderer.render(scene, camera);
    };
    const fit = (): void => {
      const width = Math.max(element.clientWidth, 1);
      renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      renderer.setSize(width, VIEW_HEIGHT, false);
      camera.aspect = width / VIEW_HEIGHT;
      camera.updateProjectionMatrix();
      draw();
    };
    const zoomOnFocus = (): void => {
      controls.enableZoom = true;
    };
    const releaseWheel = (): void => {
      controls.enableZoom = false;
    };
    controls.addEventListener('change', draw);
    canvas.addEventListener('focus', zoomOnFocus);
    canvas.addEventListener('blur', releaseWheel);
    const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit);
    resize?.observe(element);
    fit();
    onState('ready');
    return () => {
      resize?.disconnect();
      controls.dispose();
      geometry.dispose();
      material.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
    };
  }, [source, onState, theme]);
  return (
    <div
      ref={container}
      style={{ height: VIEW_HEIGHT }}
      className="w-full overflow-hidden rounded-card border border-line bg-surface"
    />
  );
}

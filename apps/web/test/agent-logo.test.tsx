// @vitest-environment jsdom
import { AGENT_DRIVER_DEFINITIONS, AGENT_DRIVER_IDS, type AgentDriverId } from '@app/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { AgentLogo } from '../src/components/AgentLogo';
import { AgentBadge } from '../src/ui/AgentBadge';
import { allByRole, cleanup, render } from './dom';

afterEach(cleanup);

/** Source of each shipped mark file, by file name. */
const SOURCES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>('../src/assets/agents/*.svg', {
      eager: true,
      query: '?raw',
      import: 'default',
    }),
  ).map(([path, source]) => [path.slice(path.lastIndexOf('/') + 1), source]),
);

/** Mark files a driver's definition names, light first. */
function markFiles(driver: AgentDriverId): string[] {
  const { icon } = AGENT_DRIVER_DEFINITIONS[driver];
  if (icon.kind === 'glyph') return [];
  return typeof icon.file === 'string' ? [icon.file] : [icon.file.light, icon.file.dark];
}

const MARKED_DRIVERS = AGENT_DRIVER_IDS.filter((driver) => markFiles(driver).length > 0);

describe('AgentLogo', () => {
  it('gives every driver but the fake one a brand mark', () => {
    expect(AGENT_DRIVER_IDS.filter((driver) => markFiles(driver).length === 0)).toEqual(['fake']);
  });

  it.each(MARKED_DRIVERS)(
    'renders the mark files of %s as separate images, in their own colours',
    (driver) => {
      const files = markFiles(driver);
      const { container } = render(<AgentLogo agent={driver} size={14} />);
      const images = [...container.querySelectorAll('img')];
      expect(images).toHaveLength(files.length);
      files.forEach((file, index) => {
        expect(images[index]?.getAttribute('src')).toContain(`/${file}`);
      });
      for (const image of images) {
        expect(image.getAttribute('src')).not.toMatch(/^data:/);
        expect(image.getAttribute('alt')).toBe('');
      }
      for (const file of files) {
        const svg = SOURCES[file] ?? '';
        expect(svg).not.toContain('currentColor');
        expect(svg).toMatch(/fill="#|stop-color="#/);
      }
      expect(container.querySelector('svg')).toBeNull();
    },
  );

  it('keeps both Codex gradients when two Codex marks share the page', () => {
    const { container } = render(
      <>
        <AgentLogo agent="codex" />
        <AgentBadge agent="codex" size={22} />
      </>,
    );
    const images = [...container.querySelectorAll('img')];
    expect(images).toHaveLength(2);
    // Each mark is its own image document: its gradient ids resolve inside
    // its own file, and none lands in this document to collide.
    expect(new Set(images.map((image) => image.getAttribute('src'))).size).toBe(1);
    expect(container.querySelector('[id], linearGradient')).toBeNull();
    const svg = SOURCES['codex.svg'] ?? '';
    expect(svg).toContain('<linearGradient id="b"');
    expect(svg).toContain('url(#b)');
  });

  it('mounts both marks of a light/dark pair and lets the theme pick one', () => {
    const { container } = render(<AgentLogo agent="opencode" size={16} />);
    expect(allByRole('img').map((logo) => logo.getAttribute('aria-label'))).toEqual(['OpenCode']);
    const [light, dark] = [...container.querySelectorAll('img')];
    expect(light?.getAttribute('src')).toMatch(/opencode-light\.svg/);
    expect(light?.className).toContain('hidden');
    expect(light?.className).toContain('[:root[data-theme=light]_&]:block');
    expect(dark?.getAttribute('src')).toMatch(/opencode-dark\.svg/);
    expect(dark?.className).toContain('[:root[data-theme=light]_&]:hidden');
    expect(container.firstElementChild?.getAttribute('style')).toContain('width: 16px');
  });

  it('keeps the fake driver a monochrome glyph in the text colour', () => {
    const { container } = render(<AgentLogo agent="fake" size={12} />);
    const glyph = container.querySelector('svg');
    expect(glyph?.getAttribute('fill')).toBe('currentColor');
    expect(glyph?.getAttribute('aria-label')).toBe('Fake agent');
    expect(container.querySelector('img')).toBeNull();
  });

  it('hides a decorative mark from assistive technology', () => {
    const { container } = render(<AgentLogo agent="claude-code" decorative />);
    expect(allByRole('img')).toEqual([]);
    expect(container.firstElementChild?.getAttribute('aria-hidden')).toBe('true');
  });

  it('ships no mark file that no driver uses', () => {
    const used = new Set(AGENT_DRIVER_IDS.flatMap(markFiles));
    expect(Object.keys(SOURCES).sort()).toEqual([...used].sort());
  });
});

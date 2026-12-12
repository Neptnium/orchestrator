import { describe, expect, it } from 'vitest';
import { binaryKindLabel, extensionOf, fileGlyph, formatBytes, gitMark } from './file-kinds';

describe('file kinds', () => {
  it('names binary files by extension, with a fallback', () => {
    expect(binaryKindLabel('bauble.png')).toBe('PNG image');
    expect(binaryKindLabel('capture.pcapng')).toBe('Packet capture');
    expect(binaryKindLabel('firmware.xyz')).toBe('XYZ file');
    expect(binaryKindLabel('firmware')).toBe('Binary file');
  });

  it('never reads inherited properties for an extension', () => {
    // Valid workspace names: they must reach the fallbacks, not Object.prototype.
    expect(binaryKindLabel('capture.__proto__')).toBe('__PROTO__ file');
    expect(binaryKindLabel('capture.constructor')).toBe('CONSTRUCTOR file');
    expect(binaryKindLabel('capture.toString')).toBe('TOSTRING file');
    expect(fileGlyph('notes.__proto__')).toEqual({ kind: 'icon' });
    expect(fileGlyph('notes.constructor')).toEqual({ kind: 'icon' });
    expect(fileGlyph('notes.hasOwnProperty')).toEqual({ kind: 'icon' });
  });

  it('chooses the glyphs of V2WorkerFiles.html', () => {
    expect(fileGlyph('README.md')).toEqual({ kind: 'markdown' });
    expect(fileGlyph('.gitignore')).toEqual({ kind: 'dot', tone: 'red' });
    expect(fileGlyph('.sops.yaml')).toEqual({ kind: 'dot', tone: 'pink' });
    expect(fileGlyph('game.toml')).toEqual({ kind: 'dot', tone: 'violet' });
    expect(fileGlyph('bauble.png')).toEqual({ kind: 'icon' });
    expect(extensionOf('.gitignore')).toBe('');
  });

  it('formats sizes and git marks', () => {
    expect(formatBytes(538)).toBe('538 B');
    expect(formatBytes(1_843_201)).toBe('1.8 MB');
    expect(formatBytes(2_457_600)).toBe('2.3 MB');
    expect(formatBytes(21_504)).toBe('21 KB');
    expect(gitMark('new')).toEqual({ letter: 'U', tone: 'green', label: 'New' });
    expect(gitMark('ignored')).toBeNull();
  });
});

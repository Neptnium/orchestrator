import { randomUUID } from 'node:crypto';
import { buildGitHubAppManifest } from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { manifestFormPage } from './github-app-flow.service.js';

describe('manifestFormPage', () => {
  const manifest = buildGitHubAppManifest({
    name: `"><script>alert('x')</script>&`,
    publicOrigin: 'https://orch.example',
    connectionId: randomUUID(),
  });
  const postUrl = 'https://ghe.example.com/settings/apps/new?state=abc&x="y"';

  it('escapes the manifest and the address, so a name cannot add markup', () => {
    const { html } = manifestFormPage({ postUrl, manifest, baseUrl: 'https://ghe.example.com' });
    expect(html).not.toContain("<script>alert('x')</script>");
    expect(html).toContain(
      'action="https://ghe.example.com/settings/apps/new?state=abc&amp;x=&quot;y&quot;"',
    );
    const value = /name="manifest" value="([^"]*)"/.exec(html)?.[1] ?? '';
    const decoded = value
      .replaceAll('&quot;', '"')
      .replaceAll('&#39;', "'")
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&amp;', '&');
    expect(JSON.parse(decoded)).toEqual(manifest);
    // One script only: the one that submits the form.
    expect(html.match(/<script/g)).toHaveLength(1);
  });

  it('allows its own script and a post to that GitHub, nothing else', () => {
    const first = manifestFormPage({ postUrl, manifest, baseUrl: 'https://ghe.example.com' });
    const second = manifestFormPage({ postUrl, manifest, baseUrl: 'https://ghe.example.com' });
    const nonce = /'nonce-([^']+)'/.exec(first.contentSecurityPolicy)?.[1] ?? '';
    expect(first.contentSecurityPolicy).toBe(
      `default-src 'none'; script-src 'nonce-${nonce}'; form-action https://ghe.example.com; base-uri 'none'; frame-ancestors 'none'`,
    );
    expect(first.html).toContain(`<script nonce="${nonce}">`);
    expect(second.contentSecurityPolicy).not.toBe(first.contentSecurityPolicy);
  });
});

import { randomUUID } from 'node:crypto';
import {
  GITHUB_APP_CALLBACK_PATH,
  GITHUB_APP_EVENTS,
  GITHUB_APP_PERMISSIONS,
  GitHubAppManifestSchema,
  gitHubAppSetupPath,
  gitHubAppWebhookPath,
} from '@app/protocol';
import { describe, expect, it } from 'vitest';
import { buildGitHubAppManifest, manifestFormPage } from './github-app-flow.service.js';

describe('buildGitHubAppManifest', () => {
  const connectionId = randomUUID();

  it.each([
    'http://localhost:3000',
    'https://localhost',
    'https://app.localhost.',
    'https://127.0.0.2',
    'https://10.1.2.3',
    'https://172.31.0.1',
    'https://192.168.0.1',
    'https://169.254.1.10',
    'https://[::1]',
    'https://[::ffff:192.168.0.1]',
    'https://[fd00::1]',
    'https://[fe80::1]',
  ])('omits the hook for %s and keeps the browser URLs', (publicOrigin) => {
    const manifest = buildGitHubAppManifest({ name: 'Local App', publicOrigin, connectionId });
    expect(manifest).not.toHaveProperty('hook_attributes');
    expect(GitHubAppManifestSchema.parse(manifest)).toMatchObject({
      url: publicOrigin,
      redirect_url: `${publicOrigin}${GITHUB_APP_CALLBACK_PATH}`,
      setup_url: `${publicOrigin}${gitHubAppSetupPath(connectionId)}`,
      default_permissions: GITHUB_APP_PERMISSIONS,
      default_events: [],
    });
  });

  it('keeps the active hook and subscribed events on a public HTTPS origin', () => {
    const publicOrigin = 'https://orch.example';
    const manifest = buildGitHubAppManifest({ name: 'Public App', publicOrigin, connectionId });
    expect(GitHubAppManifestSchema.parse(manifest)).toMatchObject({
      hook_attributes: {
        url: `${publicOrigin}${gitHubAppWebhookPath(connectionId)}`,
        active: true,
      },
      default_events: GITHUB_APP_EVENTS,
    });
  });
});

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

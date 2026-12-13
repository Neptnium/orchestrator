import { readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitepress';
import { APP_DISPLAY_NAME, APP_SLUG } from '../../../packages/protocol/src/naming.ts';
import { checkLinks } from './links.mjs';

const vitepressRequire = createRequire(import.meta.resolve('vitepress'));
const workspace = fileURLToPath(new URL('../../../', import.meta.url));
const repository = `https://github.com/Neptnium/${APP_SLUG}`;
const pagesPrefix = 'apps/docs-site/pages/';
const rootPages = new Set([
  'README.md',
  'ARCHITECTURE.md',
  'DECISIONS.md',
  'CONTRIBUTING.md',
  'PROGRESS.md',
  'AGENTS.md',
  'CLAUDE.md',
]);
const base = `${(process.env.ORCH_DOCS_BASE ?? '').replace(/\/+$/, '')}/`;

export default defineConfig({
  title: APP_DISPLAY_NAME,
  description: 'Install and use a self-hosted orchestrator for AI coding agents.',
  base,
  srcDir: '../..',
  srcExclude: [
    ...readdirSync(workspace, { withFileTypes: true }).flatMap((entry) => {
      if (entry.isDirectory() && !['apps', 'docs'].includes(entry.name))
        return [`${entry.name}/**`];
      if (entry.name.endsWith('.md') && !rootPages.has(entry.name)) return [entry.name];
      return [];
    }),
    'apps/!(docs-site|runner|server)/**',
    'apps/{runner,server}/!(README.md)',
    'apps/{runner,server}/*/**/*.md',
    'apps/docs-site/!(pages)/**',
    'docs/api/**',
  ],
  rewrites: (page) => (page.startsWith(pagesPrefix) ? page.slice(pagesPrefix.length) : page),
  outDir: 'dist',
  cacheDir: 'build/cache',
  vite: {
    publicDir: fileURLToPath(new URL('../build/public', import.meta.url)),
    // Markdown lives above this package, so resolve Vue from VitePress.
    resolve: {
      alias: [
        {
          find: /^vue$/,
          replacement: vitepressRequire.resolve('vue/dist/vue.runtime.esm-bundler.js'),
        },
        {
          find: /^vue\/server-renderer$/,
          replacement: vitepressRequire.resolve('vue/server-renderer'),
        },
      ],
    },
  },
  lastUpdated: false,
  ignoreDeadLinks: 'localhostLinks',
  buildEnd: checkLinks,
  head: [
    ['link', { rel: 'preconnect', href: 'https://fonts.googleapis.com' }],
    ['link', { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' }],
    [
      'link',
      {
        rel: 'stylesheet',
        href: 'https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap',
      },
    ],
  ],
  markdown: {
    // Repository examples use angle-bracket placeholders such as <name>.
    html: false,
    config(md) {
      const renderCode = md.renderer.rules.code_inline;
      md.renderer.rules.code_inline = (tokens, index, options, env, renderer) => {
        if (tokens[index].content.includes('{{')) tokens[index].attrSet('v-pre', '');
        return renderCode(tokens, index, options, env, renderer);
      };
      const renderLink = md.renderer.rules.link_open;
      md.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
        const token = tokens[index];
        const href = token.attrGet('href');
        if (href?.startsWith('../') && env.realPath) {
          const url = new URL(href, 'https://local.invalid');
          const source = resolve(
            dirname(env.realPath),
            decodeURIComponent(href.split(/[?#]/, 1)[0]),
          );
          const path = relative(workspace, source);
          if (/^packages\/protocol\/src\/[\w/-]+\.ts$/.test(path)) {
            if (!statSync(join(workspace, path), { throwIfNoEntry: false })?.isFile()) {
              throw new Error(`${env.relativePath}: missing source link ${href}`);
            }
            token.attrSet('href', `${repository}/blob/main/${path}${url.search}${url.hash}`);
          }
        }
        return renderLink(tokens, index, options, env, renderer);
      };
    },
  },
  themeConfig: {
    search: { provider: 'local' },
    nav: [
      { text: 'Get started', link: '/get-started.html' },
      { text: 'Install', link: '/docs/install.html' },
      { text: 'Reference', link: '/docs/api.html' },
    ],
    socialLinks: [{ icon: 'github', link: repository }],
    sidebar: [
      {
        text: 'Get started',
        items: [
          { text: 'First steps', link: '/get-started.html' },
          { text: 'Project overview', link: '/README.html' },
        ],
      },
      {
        text: 'Install',
        collapsed: false,
        items: [
          { text: 'Docker Compose', link: '/docs/install.html#docker-compose' },
          { text: 'Kubernetes with Helm', link: '/docs/install.html#kubernetes-with-helm' },
          { text: 'Releases', link: `${repository}/releases` },
        ],
      },
      {
        text: 'Configure',
        collapsed: false,
        items: [
          { text: 'Configuration overview', link: '/configure.html' },
          { text: 'Sign-in', link: '/configure.html#sign-in' },
          { text: 'Single sign-on', link: '/docs/sso.html' },
          { text: 'Organizations', link: '/configure.html#organizations' },
          { text: 'Source control', link: '/configure.html#source-control' },
          { text: 'GitHub', link: '/docs/github.html' },
          { text: 'GitLab', link: '/docs/gitlab.html' },
          { text: 'Agents and accounts', link: '/docs/real-agents.html' },
          { text: 'Models', link: '/configure.html#models' },
          { text: 'Sandbox images', link: '/docs/sandbox-images.html' },
        ],
      },
      {
        text: 'Use',
        collapsed: false,
        items: [
          { text: 'Sessions', link: '/use.html#sessions' },
          { text: 'Reviews', link: '/use.html#reviews' },
          { text: 'Automations', link: '/use.html#automations' },
          { text: 'Orchestrator', link: '/docs/orchestrator.html' },
          { text: 'Issue trackers', link: '/docs/issue-trackers.html' },
          { text: 'Chat notifications', link: '/docs/chat-notifications.html' },
        ],
      },
      {
        text: 'Operate',
        collapsed: false,
        items: [
          { text: 'Backups', link: '/operate.html#backups' },
          { text: 'Upgrades', link: '/operate.html#upgrades' },
          { text: 'Observability', link: '/docs/observability.html' },
          { text: 'Scaling', link: '/operate.html#scaling' },
        ],
      },
      {
        text: 'Security',
        collapsed: false,
        items: [
          { text: 'Security model', link: '/ARCHITECTURE.html#security-model-tonight' },
          { text: 'Audit log', link: '/ARCHITECTURE.html#audit-log' },
          { text: 'Docker sandboxes and socket proxy', link: '/docs/docker.html' },
          { text: 'Kubernetes sandboxes', link: '/docs/kubernetes.html' },
        ],
      },
      {
        text: 'Reference',
        collapsed: false,
        items: [
          { text: 'Protocol', link: '/docs/protocol.html' },
          { text: 'Public API', link: '/docs/api.html' },
          { text: 'API reference (TypeDoc)', link: '/api-reference/index.html', target: '_self' },
          { text: 'Architecture', link: '/ARCHITECTURE.html' },
          { text: 'Design specification', link: '/docs/design/v2/SPEC.html' },
          {
            text: 'Repository guides',
            collapsed: true,
            items: [
              { text: 'Contributing', link: '/CONTRIBUTING.html' },
              { text: 'Server', link: '/apps/server/README.html' },
              { text: 'Runner', link: '/apps/runner/README.html' },
              { text: 'Progress', link: '/PROGRESS.html' },
              { text: 'Agent instructions', link: '/AGENTS.html' },
              { text: 'Claude instructions', link: '/CLAUDE.html' },
            ],
          },
        ],
      },
      { text: 'Decisions', items: [{ text: 'Decision log', link: '/DECISIONS.html' }] },
    ],
  },
});

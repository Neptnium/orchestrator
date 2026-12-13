import type { SecretFormat } from '../common/secrets.js';

/*
 * What GitLab's secrets look like, so the redactor replaces them whoever
 * issued them and whenever, a restart included (docs/gitlab.md, "Secrets").
 * GitLab prefixes them; its OAuth access and refresh tokens have no
 * documented prefix and are redacted by value only.
 */

/**
 * Personal and project access tokens: `glpat-` then at least 20 characters
 * (the routable form adds `.`-separated parts). An administrator of a
 * self-managed GitLab can change this prefix; such tokens are redacted by
 * value only.
 */
export const GITLAB_ACCESS_TOKEN_FORMAT: SecretFormat = {
  pattern: /glpat-[A-Za-z0-9_.-]{19,}[A-Za-z0-9_-]/g,
  partialTail: /glpat-[A-Za-z0-9_.-]*$/,
};

/** Deploy tokens: `gldt-` then at least 20 characters. */
export const GITLAB_DEPLOY_TOKEN_FORMAT: SecretFormat = {
  pattern: /gldt-[A-Za-z0-9_-]{20,}/g,
  partialTail: /gldt-[A-Za-z0-9_-]*$/,
};

/** OAuth application secrets: `gloas-` then at least 20 characters. */
export const GITLAB_APPLICATION_SECRET_FORMAT: SecretFormat = {
  pattern: /gloas-[A-Za-z0-9_-]{20,}/g,
  partialTail: /gloas-[A-Za-z0-9_-]*$/,
};

/** Every GitLab secret format, registered with the redactor at start. */
export const GITLAB_SECRET_FORMATS: readonly SecretFormat[] = [
  GITLAB_ACCESS_TOKEN_FORMAT,
  GITLAB_DEPLOY_TOKEN_FORMAT,
  GITLAB_APPLICATION_SECRET_FORMAT,
];

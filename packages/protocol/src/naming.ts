/**
 * Human-readable product name shown in the UI, page titles and logs.
 *
 * @remarks
 * "orchestrator" is a temporary working name. This constant and `ORCH_APP_SLUG`
 * in `deploy/compose/.env` are the only places the name is defined; everything
 * else must reference them so a rename stays a two-line change. See
 * CONTRIBUTING.md, "Renaming the project".
 */
export const APP_DISPLAY_NAME = 'Orchestrator';

/**
 * Machine-friendly product slug (lowercase, no spaces).
 *
 * @remarks
 * Used for the PWA short name, cookie name prefix and default compose project
 * name. Not used in database tables, API routes or file paths on purpose.
 */
export const APP_SLUG = 'orchestrator';

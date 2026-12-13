import { DataPage } from './DataPage';

/**
 * Renders the signed-in account's Data page.
 * @returns The account settings view.
 */
export function AccountDataPage() {
  return <DataPage organization={false} />;
}

/**
 * Renders Data settings for the selected organization.
 * @returns The organization settings view.
 */
export function OrganizationDataPage() {
  return <DataPage organization />;
}

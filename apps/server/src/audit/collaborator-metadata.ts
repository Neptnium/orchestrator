/**
 * Records the session role being granted or revoked and the account it applies to.
 * @param userId - Validated collaborator account id, if available.
 * @returns Audit metadata for a session access change.
 */
export function collaboratorMetadata(userId: string | undefined) {
  return { userId, role: 'collaborator' };
}

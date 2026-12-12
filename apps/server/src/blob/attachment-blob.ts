/**
 * Blob prefix of one attachment, `attachments/<owner>/<id>`: a directory that
 * holds its bytes. Deleting the prefix also removes any temporary file an
 * interrupted write left beside them. The `attachments_blob_deletion` trigger
 * (migration `0019-attachments-retention`) queues the same prefix when the row
 * is deleted. Attachments stored before this layout are a file at this path,
 * which the same deletion removes.
 *
 * @param ownerId - Owner's user id.
 * @param attachmentId - Attachment id.
 * @returns The prefix.
 */
export function attachmentBlobPrefix(ownerId: string, attachmentId: string): string {
  return `attachments/${ownerId}/${attachmentId}`;
}

/**
 * Blob key of an attachment's bytes, inside {@link attachmentBlobPrefix}.
 *
 * @param ownerId - Owner's user id.
 * @param attachmentId - Attachment id.
 * @returns The key.
 */
export function attachmentBlobKey(ownerId: string, attachmentId: string): string {
  return `${attachmentBlobPrefix(ownerId, attachmentId)}/data`;
}

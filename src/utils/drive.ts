/**
 * Google Drive utilities
 */

const FILE_ID_PATTERN = '[A-Za-z0-9_-]{10,}';

/**
 * Extract a Drive file id from a share/open link.
 * Supports /d/{id}/ paths (file, document, ...) and ?id={id} / &id={id} params.
 */
export function extractDriveFileId(url: string): string | null {
  const pathMatch = url.match(new RegExp(`/d/(${FILE_ID_PATTERN})`));
  if (pathMatch) return pathMatch[1];
  const paramMatch = url.match(new RegExp(`[?&]id=(${FILE_ID_PATTERN})`));
  return paramMatch ? paramMatch[1] : null;
}

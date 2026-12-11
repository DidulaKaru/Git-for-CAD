import type { PrintPackFileEntry, PrintPackResponse } from '@shared/schemas';
import { downloadZip } from 'client-zip';

export interface PrintPackStreamProgress {
  completedFiles: number;
  totalFiles: number;
  currentFilename: string;
}

export interface StreamPrintPackOptions {
  fetchImpl?: typeof fetch;
  onProgress?: (info: PrintPackStreamProgress) => void;
}

export interface StreamPrintPackResult {
  blob: Blob;
  archiveFilename: string;
  fileCount: number;
}

function toCanonicalArchiveEntryName(entry: PrintPackFileEntry): string {
  const base = (entry.filename.split(/[\\/]/).pop() ?? entry.filename).trim();
  return base || `${entry.partSlug}.stl`;
}

/**
 * Streams printable synced meshes directly from Cloudflare R2 presigned `GET` URLs
 * into a single `.zip` archive in the browser via `client-zip`.
 *
 * Invariants (AGENTS.md Rules 2 & 4):
 * - Never proxies binary mesh streams through Hono.
 * - Preserves exact canonical filenames (e.g. `Chassis.stl`, `Wheel.3mf`) with zero
 *   version-number suffixes and zero quantity duplication.
 */
export async function streamPrintPackZip(
  pack: PrintPackResponse,
  options?: StreamPrintPackOptions,
): Promise<StreamPrintPackResult> {
  const entries = pack.files ?? [];
  if (entries.length === 0) {
    throw new Error('Print Pack contains zero synced printable mesh files.');
  }

  const fetchImpl = options?.fetchImpl ?? fetch;
  const totalFiles = entries.length;

  async function* streamEntries(): AsyncGenerator<{
    name: string;
    input: Response;
  }> {
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      const canonicalFilename = toCanonicalArchiveEntryName(entry);

      const response = await fetchImpl(entry.downloadUrl, {
        method: 'GET',
      });

      if (!response.ok) {
        throw new Error(
          `Failed to stream "${canonicalFilename}" from R2 (${response.status} ${response.statusText}).`,
        );
      }

      options?.onProgress?.({
        completedFiles: i + 1,
        totalFiles,
        currentFilename: canonicalFilename,
      });

      yield {
        name: canonicalFilename,
        input: response,
      };
    }
  }

  const archiveResponse = downloadZip(streamEntries());
  const blob = await archiveResponse.blob();
  const archiveFilename =
    pack.archiveFilename?.trim() ||
    `${pack.projectSlug}-v${pack.versionNumber}-print-pack.zip`;

  return {
    blob,
    archiveFilename,
    fileCount: totalFiles,
  };
}

/**
 * Triggers a browser file save for a streamed Print Pack `.zip` `Blob`.
 */
export function triggerBrowserZipDownload(blob: Blob, archiveFilename: string): void {
  if (typeof document === 'undefined') {
    throw new Error('triggerBrowserZipDownload requires a browser document environment.');
  }

  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = archiveFilename;
    anchor.rel = 'noopener noreferrer';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

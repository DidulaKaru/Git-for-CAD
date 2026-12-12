import {
  isSolidWorksTempFile,
  type CommitPartChange,
  type SyncPresignedPullFile,
  type SyncPresignPullRequest,
  type SyncPresignPullResponse,
  type SyncPullCandidateSlot,
  type SyncPushCandidatePart,
} from '@shared/schemas';
import { api, type PartDetail, type PresignUploadItem } from './api';
import { uploadFileToPresignedUrl } from './hash';
import { writeBinaryFileToDirectory } from './local-fs';
import type {
  LocalDirectoryScanResult,
  LocalScannedValidFile,
  LocalSyncProgressEvent,
  LocalSyncPullResult,
  LocalSyncPushResult,
  LocalSyncReconciliation,
  SyncDirectoryHandleLike,
} from './local-sync-types';

/**
 * Reconciles a scanned local CAD directory against the active remote project manifest:
 * - Compares local SHA-256 digests against remote `cadHash` / `meshHash` slots so timestamp-only
 *   saves or thumbnail cache touches never create redundant uploads.
 * - Auto-sets `requiresMesh = false` for `.sldasm` SolidWorks assemblies while preserving
 *   manual `requiresMesh` overrides on existing parts.
 * - Flags parts locked by other teammates (`lockedByOther`) and remote slots missing locally (`toPull`).
 */
export function reconcileLocalDirectoryWithParts(params: {
  scan: LocalDirectoryScanResult;
  remoteParts: PartDetail[];
  currentUserId: string;
}): LocalSyncReconciliation {
  const { scan, remoteParts, currentUserId } = params;

  const remoteBySlug = new Map<string, PartDetail>();
  for (const remote of remoteParts) {
    remoteBySlug.set(remote.partSlug, remote);
  }

  const localBySlug = new Map<
    string,
    { cad?: LocalScannedValidFile; mesh?: LocalScannedValidFile }
  >();
  const filesByKey: Record<string, LocalScannedValidFile> = {};

  for (const file of scan.validFiles) {
    filesByKey[`${file.partSlug}:${file.slot}`] = file;
    const existing = localBySlug.get(file.partSlug) ?? {};
    if (file.slot === 'cad') {
      existing.cad = file;
    } else {
      existing.mesh = file;
    }
    localBySlug.set(file.partSlug, existing);
  }

  const conflictKeys = new Set<string>(
    scan.cardinalityConflicts.map((conflict) => `${conflict.partSlug}:${conflict.slot}`),
  );

  const toPush: SyncPushCandidatePart[] = [];
  let inSyncCount = 0;
  let unchangedTouchCount = 0;

  const sortedLocalEntries = Array.from(localBySlug.entries()).sort(([a], [b]) =>
    a.localeCompare(b),
  );

  for (const [partSlug, local] of sortedLocalEntries) {
    const remote = remoteBySlug.get(partSlug);

    let cadChanged = false;
    if (local.cad) {
      const remoteCadSha = remote?.cadHash ?? null;
      if (remoteCadSha !== null && local.cad.sha256 === remoteCadSha) {
        inSyncCount++;
        if (!local.cad.fromHashCache) {
          unchangedTouchCount++;
        }
      } else {
        cadChanged = true;
      }
    }

    let meshChanged = false;
    if (local.mesh) {
      const remoteMeshSha = remote?.meshHash ?? null;
      if (remoteMeshSha !== null && local.mesh.sha256 === remoteMeshSha) {
        inSyncCount++;
        if (!local.mesh.fromHashCache) {
          unchangedTouchCount++;
        }
      } else {
        meshChanged = true;
      }
    }

    if (cadChanged || meshChanged) {
      const isAssembly = Boolean(local.cad?.isAssembly || remote?.isAssembly);
      const requiresMesh = isAssembly ? false : remote ? remote.requiresMesh : true;
      const lockedByOther =
        remote?.lock && remote.lock.lockedById !== currentUserId
          ? {
              lockedById: remote.lock.lockedById,
              lockedByName: remote.lock.lockedByName,
            }
          : null;

      toPush.push({
        partSlug,
        existingPartId: remote?.id ?? null,
        isNewPart: !remote,
        requiresMesh,
        isAssembly,
        cad: local.cad
          ? {
              filename: local.cad.filename,
              sha256: local.cad.sha256,
              sizeBytes: local.cad.sizeBytes,
              changed: cadChanged,
            }
          : null,
        mesh: local.mesh
          ? {
              filename: local.mesh.filename,
              sha256: local.mesh.sha256,
              sizeBytes: local.mesh.sizeBytes,
              changed: meshChanged,
            }
          : null,
        lockedByOther,
      });
    }
  }

  const toPull: SyncPullCandidateSlot[] = [];
  for (const remote of remoteParts) {
    const local = localBySlug.get(remote.partSlug);

    if (remote.cadHash && !local?.cad && !conflictKeys.has(`${remote.partSlug}:cad`)) {
      toPull.push({
        partId: remote.id,
        partSlug: remote.partSlug,
        slot: 'cad',
        filename: remote.cadFilename ?? `${remote.partSlug}.sldprt`,
        remoteSha256: remote.cadHash,
        localSha256: null,
        sizeBytes: remote.cadSizeBytes,
        slotVersion: remote.cadVersion,
        reason: 'MISSING_LOCALLY',
      });
    }

    if (remote.meshHash && !local?.mesh && !conflictKeys.has(`${remote.partSlug}:mesh`)) {
      toPull.push({
        partId: remote.id,
        partSlug: remote.partSlug,
        slot: 'mesh',
        filename: remote.meshFilename ?? `${remote.partSlug}.stl`,
        remoteSha256: remote.meshHash,
        localSha256: null,
        sizeBytes: remote.meshSizeBytes,
        slotVersion: remote.meshVersion,
        reason: 'MISSING_LOCALLY',
      });
    }
  }

  const hasLockConflicts = toPush.some((part) => part.lockedByOther !== null);

  return {
    scannedAt: scan.scannedAt,
    directoryName: scan.directoryName,
    toPush,
    toPull,
    inSyncCount,
    unchangedTouchCount,
    ignoredFiles: scan.ignoredFiles,
    cardinalityConflicts: scan.cardinalityConflicts,
    hasLockConflicts,
    filesByKey,
  };
}

/**
 * Executes an atomic Local Sync Push:
 * 1. Validates part selection, commit message, and teammate check-out locks.
 * 2. Presigns ONLY modified/new file slots (`slot.changed === true`), deduplicating by SHA-256.
 * 3. Streams uncached blobs directly from disk to Cloudflare R2 via presigned `PUT` URLs.
 * 4. Confirms newly uploaded blobs and commits a single atomic D1 snapshot (`vN`).
 */
export async function executeLocalSyncPush(params: {
  projectId: string;
  reconciliation: LocalSyncReconciliation;
  commitMessage: string;
  selectedPartSlugs?: string[];
  onProgress?: (event: LocalSyncProgressEvent) => void;
  uploadFn?: typeof uploadFileToPresignedUrl;
}): Promise<LocalSyncPushResult> {
  const { projectId, reconciliation, commitMessage, selectedPartSlugs, onProgress } = params;
  const uploadImpl = params.uploadFn ?? uploadFileToPresignedUrl;

  const selectedSet = selectedPartSlugs ? new Set(selectedPartSlugs) : null;
  const selectedParts = selectedSet
    ? reconciliation.toPush.filter((candidate) => selectedSet.has(candidate.partSlug))
    : reconciliation.toPush;

  if (selectedParts.length === 0) {
    throw new Error('Select at least one modified local part to push.');
  }

  const trimmedMessage = commitMessage.trim();
  if (!trimmedMessage) {
    throw new Error('Commit message is required to push a local sync snapshot.');
  }

  const lockedConflicts = selectedParts.filter((part) => part.lockedByOther !== null);
  if (lockedConflicts.length > 0) {
    const conflictSummary = lockedConflicts
      .map(
        (part) => `${part.partSlug} (locked by ${part.lockedByOther?.lockedByName ?? 'teammate'})`,
      )
      .join(', ');
    throw new Error(`Cannot push parts locked by another user: ${conflictSummary}`);
  }

  const uniqueModifiedBySha = new Map<string, LocalScannedValidFile>();
  for (const part of selectedParts) {
    if (part.cad?.changed) {
      const scanned = reconciliation.filesByKey[`${part.partSlug}:cad`];
      if (!scanned) {
        throw new Error(
          `Local CAD file handle for "${part.partSlug}" is missing. Please rescan the directory.`,
        );
      }
      if (!uniqueModifiedBySha.has(scanned.sha256)) {
        uniqueModifiedBySha.set(scanned.sha256, scanned);
      }
    }

    if (part.mesh?.changed) {
      const scanned = reconciliation.filesByKey[`${part.partSlug}:mesh`];
      if (!scanned) {
        throw new Error(
          `Local Mesh file handle for "${part.partSlug}" is missing. Please rescan the directory.`,
        );
      }
      if (!uniqueModifiedBySha.has(scanned.sha256)) {
        uniqueModifiedBySha.set(scanned.sha256, scanned);
      }
    }
  }

  const uniqueModifiedFiles = Array.from(uniqueModifiedBySha.values());
  if (uniqueModifiedFiles.length === 0) {
    throw new Error('No modified CAD or Mesh slots were found in the selected parts.');
  }

  onProgress?.({
    phase: 'presigning',
    completed: 0,
    total: uniqueModifiedFiles.length,
    detail: `Presigning ${uniqueModifiedFiles.length} modified file(s)...`,
  });

  const presignedUploads: PresignUploadItem[] = [];
  for (let i = 0; i < uniqueModifiedFiles.length; i += 100) {
    const batch = uniqueModifiedFiles.slice(i, i + 100);
    const presignRes = await api.presignUploads({
      files: batch.map((item) => ({
        sha256: item.sha256,
        filename: item.filename,
        sizeBytes: item.sizeBytes,
        contentType: item.file.type || 'application/octet-stream',
      })),
    });
    presignedUploads.push(...presignRes.uploads);
  }

  let uploadedBlobCount = 0;
  let deduplicatedBlobCount = 0;
  const newlyUploadedHashes: string[] = [];

  const pendingUploads = presignedUploads.filter((item) => !item.alreadyExists);
  for (const item of presignedUploads) {
    if (item.alreadyExists) {
      deduplicatedBlobCount++;
      continue;
    }

    const localFile = uniqueModifiedBySha.get(item.sha256);
    if (!localFile) {
      throw new Error(`Unexpected presigned upload response for unknown hash ${item.sha256}.`);
    }
    if (!item.uploadUrl) {
      throw new Error(`Missing presigned R2 upload URL for "${localFile.filename}".`);
    }

    onProgress?.({
      phase: 'uploading',
      completed: uploadedBlobCount,
      total: pendingUploads.length,
      currentFile: localFile.filename,
      detail: `Streaming ${localFile.filename} directly to R2...`,
    });

    await uploadImpl({
      uploadUrl: item.uploadUrl,
      file: localFile.file,
      headers: item.headers,
    });

    uploadedBlobCount++;
    newlyUploadedHashes.push(item.sha256);

    onProgress?.({
      phase: 'uploading',
      completed: uploadedBlobCount,
      total: pendingUploads.length,
      currentFile: localFile.filename,
      detail: `Uploaded ${localFile.filename} (${uploadedBlobCount}/${pendingUploads.length})`,
    });
  }

  if (uploadedBlobCount > 0) {
    onProgress?.({
      phase: 'confirming',
      completed: 0,
      total: newlyUploadedHashes.length,
      detail: `Confirming ${newlyUploadedHashes.length} uploaded R2 blob(s)...`,
    });

    for (let i = 0; i < newlyUploadedHashes.length; i += 100) {
      const hashBatch = newlyUploadedHashes.slice(i, i + 100);
      await api.confirmBlobs(hashBatch);
    }
  }

  const changes: CommitPartChange[] = selectedParts.map((part) => {
    const change: CommitPartChange = {
      partSlug: part.partSlug,
    };

    if (part.cad?.changed) {
      change.cadHash = part.cad.sha256;
      change.cadFilename = part.cad.filename;
    }

    if (part.mesh?.changed) {
      change.meshHash = part.mesh.sha256;
      change.meshFilename = part.mesh.filename;
    }

    if (part.isAssembly) {
      change.requiresMesh = false;
    } else if (part.isNewPart) {
      change.requiresMesh = part.requiresMesh;
    }

    return change;
  });

  onProgress?.({
    phase: 'committing',
    completed: 0,
    total: changes.length,
    detail: `Committing atomic snapshot across ${changes.length} part(s)...`,
  });

  const commitRes = await api.commitSnapshot(projectId, {
    message: trimmedMessage,
    changes,
  });

  onProgress?.({
    phase: 'committing',
    completed: changes.length,
    total: changes.length,
    detail: `Committed snapshot v${commitRes.commit.versionNumber}.`,
  });

  return {
    snapshotId: commitRes.commit.snapshotId,
    versionNumber: commitRes.commit.versionNumber,
    updatedPartCount: commitRes.commit.updatedPartCount,
    uploadedBlobCount,
    deduplicatedBlobCount,
  };
}

/**
 * Executes a Local Sync Pull:
 * 1. Requests presigned R2 `GET` URLs for the requested part slots.
 * 2. Streams binary files directly from Cloudflare R2 to the browser.
 * 3. Writes each file directly into the local CAD workspace folder with its exact canonical
 *    filename (`Chassis_Main.SLDPRT`, `Chassis_Main.stl` — Rule 4: zero version suffixes).
 */
export async function executeLocalSyncPull(params: {
  dirHandle: SyncDirectoryHandleLike;
  candidates: SyncPullCandidateSlot[];
  presignPull: (input: SyncPresignPullRequest) => Promise<SyncPresignPullResponse>;
  fetchImpl?: typeof fetch;
  onProgress?: (event: LocalSyncProgressEvent) => void;
}): Promise<LocalSyncPullResult> {
  const { dirHandle, candidates, presignPull, onProgress } = params;
  const fetcher = params.fetchImpl ?? fetch;

  if (candidates.length === 0) {
    return {
      writtenFiles: [],
      skippedFiles: [],
      totalBytesWritten: 0,
    };
  }

  onProgress?.({
    phase: 'presigning',
    completed: 0,
    total: candidates.length,
    detail: `Requesting presigned R2 download URLs for ${candidates.length} file(s)...`,
  });

  const presignedFiles: SyncPresignedPullFile[] = [];
  for (let i = 0; i < candidates.length; i += 400) {
    const batch = candidates.slice(i, i + 400);
    const response = await presignPull({
      items: batch.map((candidate) => ({
        partId: candidate.partId,
        slot: candidate.slot,
      })),
    });
    presignedFiles.push(...response.files);
  }

  const returnedSlotKeys = new Set(
    presignedFiles.map((file) => `${file.partId}:${file.slot}`),
  );

  const writtenFiles: string[] = [];
  const skippedFiles: string[] = [];
  let totalBytesWritten = 0;

  for (const candidate of candidates) {
    if (!returnedSlotKeys.has(`${candidate.partId}:${candidate.slot}`)) {
      skippedFiles.push(candidate.filename);
    }
  }

  for (let index = 0; index < presignedFiles.length; index++) {
    const file = presignedFiles[index];
    const safeName = (file.filename.split(/[\\/]/).pop() ?? file.filename).trim();

    if (!safeName || isSolidWorksTempFile(safeName)) {
      skippedFiles.push(file.filename);
      continue;
    }

    onProgress?.({
      phase: 'downloading',
      completed: index,
      total: presignedFiles.length,
      currentFile: safeName,
      detail: `Streaming ${safeName} directly from R2...`,
    });

    const response = await fetcher(file.downloadUrl);
    if (!response.ok) {
      throw new Error(
        `R2 direct download failed for "${safeName}" with HTTP ${response.status} ${response.statusText}`,
      );
    }

    const buffer = await response.arrayBuffer();

    onProgress?.({
      phase: 'writing-disk',
      completed: index,
      total: presignedFiles.length,
      currentFile: safeName,
      detail: `Writing ${safeName} to local CAD directory...`,
    });

    const bytesWritten = await writeBinaryFileToDirectory(dirHandle, safeName, buffer);
    writtenFiles.push(safeName);
    totalBytesWritten += bytesWritten;

    onProgress?.({
      phase: 'writing-disk',
      completed: index + 1,
      total: presignedFiles.length,
      currentFile: safeName,
      detail: `Saved ${safeName} (${index + 1}/${presignedFiles.length})`,
    });
  }

  return {
    writtenFiles,
    skippedFiles,
    totalBytesWritten,
  };
}

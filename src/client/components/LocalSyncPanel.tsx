import {
  AlertTriangle,
  ArrowDownToLine,
  ArrowUpFromLine,
  CheckCircle2,
  Eye,
  FileBox,
  FileCode2,
  Filter,
  FolderOpen,
  FolderSync,
  Lock,
  RefreshCw,
  Unlink,
} from 'lucide-react';
import type * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { api, ApiError, type PartDetail } from '@/lib/api';
import {
  isFileSystemAccessSupported,
  LocalFileHashCache,
  pickLocalCadDirectory,
  scanLocalCadDirectory,
  startLocalDirectoryWatcher,
} from '@/lib/local-fs';
import {
  executeLocalSyncPull,
  executeLocalSyncPush,
  reconcileLocalDirectoryWithParts,
} from '@/lib/local-sync';
import type {
  DirectoryWatchMechanism,
  LocalDirectoryScanResult,
  LocalSyncProgressEvent,
  SyncDirectoryHandleLike,
} from '@/lib/local-sync-types';
import { formatBytes, shortHash } from '@/lib/utils';

export interface LocalSyncPanelProps {
  projectId: string;
  projectSlug: string;
  nextVersionNumber: number;
  remoteParts: PartDetail[];
  currentUserId: string;
  r2Configured: boolean;
  isViewingHead: boolean;
  onSyncCompleted: () => Promise<void> | void;
}

export function LocalSyncPanel({
  projectId,
  projectSlug,
  nextVersionNumber,
  remoteParts,
  currentUserId,
  r2Configured,
  isViewingHead,
  onSyncCompleted,
}: LocalSyncPanelProps): React.JSX.Element {
  const [dirHandle, setDirHandle] = useState<SyncDirectoryHandleLike | null>(null);
  const [watchMechanism, setWatchMechanism] = useState<DirectoryWatchMechanism | null>(null);
  const [latestScan, setLatestScan] = useState<LocalDirectoryScanResult | null>(null);
  const [scanning, setScanning] = useState(false);
  const [commitMessage, setCommitMessage] = useState('');
  const [busyMode, setBusyMode] = useState<'push' | 'pull' | null>(null);
  const [progress, setProgress] = useState<LocalSyncProgressEvent | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  const hashCacheRef = useRef<LocalFileHashCache>(new LocalFileHashCache());
  const scanInFlightRef = useRef(false);
  const fsSupported = isFileSystemAccessSupported();

  // Reset linked folder state when switching projects
  useEffect(() => {
    setDirHandle(null);
    setWatchMechanism(null);
    setLatestScan(null);
    setCommitMessage('');
    setSyncError(null);
    setProgress(null);
    hashCacheRef.current.clear();
  }, [projectId]);

  const runScan = useCallback(async (targetHandle: SyncDirectoryHandleLike) => {
    if (scanInFlightRef.current) return;
    scanInFlightRef.current = true;
    setScanning(true);
    setSyncError(null);
    try {
      const result = await scanLocalCadDirectory(targetHandle, hashCacheRef.current);
      setLatestScan(result);
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to scan local CAD workspace directory.';
      setSyncError(msg);
      toast.error(msg);
    } finally {
      setScanning(false);
      scanInFlightRef.current = false;
    }
  }, []);

  // Attach FileSystemObserver + metadata polling watcher whenever a folder is linked
  useEffect(() => {
    if (!dirHandle) {
      setWatchMechanism(null);
      return;
    }

    void runScan(dirHandle);

    const watcher = startLocalDirectoryWatcher({
      dirHandle,
      onRelevantChange: () => {
        void runScan(dirHandle);
      },
      pollIntervalMs: 1500,
      debounceMs: 300,
    });
    setWatchMechanism(watcher.mechanism);

    return () => {
      watcher.stop();
    };
  }, [dirHandle, runScan]);

  const reconciliation = useMemo(() => {
    if (!latestScan) return null;
    return reconcileLocalDirectoryWithParts({
      scan: latestScan,
      remoteParts,
      currentUserId,
    });
  }, [latestScan, remoteParts, currentUserId]);

  async function handleLinkFolder(): Promise<void> {
    setSyncError(null);
    try {
      const handle = await pickLocalCadDirectory(projectSlug);
      hashCacheRef.current.clear();
      setDirHandle(handle);
      toast.success(`Linked local CAD folder "${handle.name}"`);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      const msg = err instanceof Error ? err.message : 'Could not link local CAD directory.';
      setSyncError(msg);
      toast.error(msg);
    }
  }

  function handleUnlinkFolder(): void {
    setDirHandle(null);
    setWatchMechanism(null);
    setLatestScan(null);
    setSyncError(null);
    setProgress(null);
    hashCacheRef.current.clear();
    toast.success('Unlinked local CAD folder');
  }

  async function handleSyncPush(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!dirHandle || !reconciliation || reconciliation.toPush.length === 0) return;

    const trimmedMsg = commitMessage.trim();
    if (!trimmedMsg) {
      setSyncError('Please enter a commit message describing your local CAD changes.');
      return;
    }

    setBusyMode('push');
    setSyncError(null);
    setProgress(null);
    try {
      const result = await executeLocalSyncPush({
        projectId,
        reconciliation,
        commitMessage: trimmedMsg,
        onProgress: (ev) => setProgress(ev),
      });

      const dedupNote =
        result.deduplicatedBlobCount > 0
          ? `, ${result.deduplicatedBlobCount} deduplicated`
          : '';
      toast.success(
        `Pushed v${result.versionNumber} (${result.updatedPartCount} part(s), ${result.uploadedBlobCount} uploaded${dedupNote})`,
      );
      setCommitMessage('');
      await onSyncCompleted();
      await runScan(dirHandle);
    } catch (err) {
      const msg =
        err instanceof ApiError || err instanceof Error ? err.message : 'Local Sync Push failed.';
      setSyncError(msg);
      toast.error(msg);
    } finally {
      setBusyMode(null);
      setProgress(null);
    }
  }

  async function handleSyncPull(): Promise<void> {
    if (!dirHandle || !reconciliation || reconciliation.toPull.length === 0) return;

    setBusyMode('pull');
    setSyncError(null);
    setProgress(null);
    try {
      const result = await executeLocalSyncPull({
        dirHandle,
        candidates: reconciliation.toPull,
        presignPull: (req) => api.presignSyncPull(projectId, req),
        onProgress: (ev) => setProgress(ev),
      });

      toast.success(
        `Pulled ${result.writtenFiles.length} file(s) (${formatBytes(result.totalBytesWritten)}) to "${dirHandle.name}"`,
      );
      await runScan(dirHandle);
    } catch (err) {
      const msg =
        err instanceof ApiError || err instanceof Error ? err.message : 'Local Sync Pull failed.';
      setSyncError(msg);
      toast.error(msg);
    } finally {
      setBusyMode(null);
      setProgress(null);
    }
  }

  if (!dirHandle) {
    return (
      <section
        aria-label="Zero-Install Local Sync"
        className="flex flex-col gap-3 rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
      >
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
            <FolderSync className="h-4 w-4" />
          </div>
          <div className="space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-zinc-100">Zero-Install Local CAD Sync</h2>
              <Badge variant="outline" className="font-mono text-[10px] text-zinc-400">
                File System Access API
              </Badge>
            </div>
            <p className="text-xs text-zinc-400">
              Link a local Windows CAD folder to auto-detect <code className="font-mono">Ctrl+S</code>{' '}
              saves, filter out <code className="font-mono">~$*</code> SolidWorks locks, and push/pull
              canonical files directly to R2.
            </p>
            {!fsSupported && (
              <p className="text-[11px] text-amber-400">
                Chrome or Microsoft Edge is required for live local folder sync. Manual drag-and-drop
                commits remain available above.
              </p>
            )}
          </div>
        </div>

        <Button
          type="button"
          size="sm"
          variant="secondary"
          data-testid="link-local-folder-btn"
          disabled={!isViewingHead || !fsSupported}
          onClick={() => void handleLinkFolder()}
          className="shrink-0"
        >
          <FolderOpen className="h-3.5 w-3.5" />
          Link Local Folder
        </Button>
      </section>
    );
  }

  const pushCount = reconciliation?.toPush.length ?? 0;
  const pullCount = reconciliation?.toPull.length ?? 0;
  const ignoredCount = reconciliation?.ignoredFiles.length ?? 0;
  const conflictCount = reconciliation?.cardinalityConflicts.length ?? 0;
  const inSyncCount = reconciliation?.inSyncCount ?? 0;
  const hasLockConflicts = reconciliation?.hasLockConflicts ?? false;

  return (
    <section
      aria-label="Zero-Install Local Sync Workspace"
      data-testid="local-sync-panel"
      className="space-y-3 rounded-lg border border-emerald-500/30 bg-zinc-900/60 p-4"
    >
      {/* Linked Directory Header */}
      <div className="flex flex-col gap-3 border-b border-zinc-800/80 pb-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <FolderSync className="h-4 w-4 text-emerald-400" />
          <span className="text-sm font-semibold text-zinc-100">Local Sync Linked</span>
          <Badge
            variant="synced"
            data-testid="linked-folder-name"
            className="font-mono text-[11px]"
          >
            {dirHandle.name}
          </Badge>
          {watchMechanism && (
            <Badge variant="outline" className="font-mono text-[10px] text-zinc-400">
              <Eye className="h-3 w-3" />
              {watchMechanism === 'file-system-observer'
                ? 'FileSystemObserver'
                : 'Metadata Polling'}
            </Badge>
          )}
          <Badge
            variant="outline"
            data-testid="sync-in-sync-count"
            className="font-mono text-[10px] text-emerald-300 border-emerald-500/30"
          >
            {inSyncCount} synced slot{inSyncCount === 1 ? '' : 's'}
          </Badge>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="xs"
            variant="outline"
            data-testid="sync-rescan-btn"
            disabled={scanning || busyMode !== null}
            onClick={() => void runScan(dirHandle)}
          >
            <RefreshCw className={scanning ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'} />
            Rescan
          </Button>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            data-testid="unlink-local-folder-btn"
            disabled={busyMode !== null}
            onClick={handleUnlinkFolder}
          >
            <Unlink className="h-3.5 w-3.5" />
            Unlink
          </Button>
        </div>
      </div>

      {/* Active Sync Pipeline Progress */}
      {progress && (
        <div className="flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
          <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />
          <span className="font-mono">{progress.detail}</span>
        </div>
      )}

      {/* Sync Error Banner */}
      {syncError && (
        <div className="flex items-start gap-2 rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
          <span>{syncError}</span>
        </div>
      )}

      {/* Filtered SolidWorks Noise Strip */}
      {ignoredCount > 0 && reconciliation && (
        <div
          data-testid="sync-ignored-noise-banner"
          className="flex items-start gap-2 rounded-md border border-zinc-800 bg-zinc-950/60 px-3 py-2 text-xs text-zinc-400"
        >
          <Filter className="mt-0.5 h-3.5 w-3.5 shrink-0 text-zinc-500" />
          <div>
            <span className="font-medium text-zinc-300">
              Filtered {ignoredCount} noise file{ignoredCount === 1 ? '' : 's'}:{' '}
            </span>
            <span className="font-mono text-zinc-400">
              {reconciliation.ignoredFiles
                .slice(0, 6)
                .map((f) => f.filename)
                .join(', ')}
              {ignoredCount > 6 ? ` (+${ignoredCount - 6} more)` : ''}
            </span>
          </div>
        </div>
      )}

      {/* Strict 1:1 Cardinality Conflict Alert */}
      {conflictCount > 0 && reconciliation && (
        <div
          data-testid="sync-cardinality-conflict-banner"
          className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div className="space-y-1">
            <p className="font-semibold">
              1:1 CAD-to-Mesh Cardinality Conflict Detected ({conflictCount})
            </p>
            {reconciliation.cardinalityConflicts.map((c) => (
              <p key={`${c.partSlug}:${c.slot}`} className="font-mono text-[11px]">
                {c.partSlug} ({c.slot.toUpperCase()}): {c.filenames.join(' vs ')} — keep only one
                file per slot.
              </p>
            ))}
          </div>
        </div>
      )}

      {/* Clean Synced State */}
      {reconciliation &&
        pushCount === 0 &&
        pullCount === 0 &&
        conflictCount === 0 && (
          <div
            data-testid="sync-all-clean-banner"
            className="flex items-center gap-2 rounded-md border border-emerald-500/20 bg-emerald-500/5 px-3 py-2 text-xs text-emerald-300"
          >
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            <span>
              Local workspace matches HEAD ({inSyncCount} file{inSyncCount === 1 ? '' : 's'}{' '}
              in sync). Press <code className="font-mono">Ctrl+S</code> in SolidWorks to detect
              deltas automatically.
            </span>
          </div>
        )}

      {/* Outgoing Push Delta Queue */}
      {reconciliation && pushCount > 0 && (
        <form
          onSubmit={handleSyncPush}
          data-testid="sync-push-section"
          className="space-y-3 rounded-md border border-zinc-800 bg-zinc-950/70 p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
              <ArrowUpFromLine className="h-3.5 w-3.5 text-emerald-400" />
              <span>
                Local Changes Ready to Push ({pushCount} part{pushCount === 1 ? '' : 's'})
              </span>
            </div>
            {!r2Configured && (
              <span className="text-[11px] text-amber-400">
                R2 unconfigured — only deduplicated hashes can commit
              </span>
            )}
          </div>

          <div className="space-y-1.5">
            {reconciliation.toPush.map((part) => (
              <div
                key={part.partSlug}
                data-testid={`sync-push-part-${part.partSlug}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-zinc-800/80 bg-zinc-900/60 px-2.5 py-1.5 text-xs"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono font-semibold text-zinc-100">{part.partSlug}</span>
                  <Badge variant={part.isNewPart ? 'synced' : 'outline'} className="text-[10px]">
                    {part.isNewPart ? 'New Part' : 'Modified'}
                  </Badge>
                  {part.isAssembly && (
                    <Badge
                      variant="outline"
                      className="font-mono text-[10px] text-sky-300 border-sky-500/30"
                    >
                      .sldasm (requires_mesh=false)
                    </Badge>
                  )}
                  {part.lockedByOther && (
                    <Badge variant="destructive" className="text-[10px]">
                      <Lock className="h-3 w-3" />
                      Locked by {part.lockedByOther.lockedByName}
                    </Badge>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-zinc-400">
                  {part.cad?.changed && (
                    <span className="inline-flex items-center gap-1 text-emerald-300">
                      <FileCode2 className="h-3 w-3" />
                      {part.cad.filename} ({shortHash(part.cad.sha256)})
                    </span>
                  )}
                  {part.mesh?.changed && (
                    <span className="inline-flex items-center gap-1 text-sky-300">
                      <FileBox className="h-3 w-3" />
                      {part.mesh.filename} ({shortHash(part.mesh.sha256)})
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <Input
              data-testid="sync-commit-message"
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              placeholder={`Describe local changes for v${nextVersionNumber}...`}
              className="h-8 flex-1 text-xs"
              maxLength={500}
              disabled={busyMode !== null || !isViewingHead}
              required
            />
            <Button
              type="submit"
              size="sm"
              data-testid="sync-push-btn"
              disabled={
                busyMode !== null ||
                !isViewingHead ||
                hasLockConflicts ||
                !commitMessage.trim()
              }
            >
              <ArrowUpFromLine className="h-3.5 w-3.5" />
              {busyMode === 'push'
                ? 'Pushing Delta...'
                : `Sync Push Delta (v${nextVersionNumber})`}
            </Button>
          </div>
        </form>
      )}

      {/* Incoming Pull Queue (Missing Remote Files) */}
      {reconciliation && pullCount > 0 && (
        <div
          data-testid="sync-pull-section"
          className="flex flex-col gap-2.5 rounded-md border border-zinc-800 bg-zinc-950/70 p-3 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs font-semibold text-zinc-200">
              <ArrowDownToLine className="h-3.5 w-3.5 text-sky-400" />
              <span>
                {pullCount} Remote File{pullCount === 1 ? '' : 's'} Missing Locally
              </span>
            </div>
            <p className="font-mono text-[11px] text-zinc-400">
              {reconciliation.toPull
                .slice(0, 6)
                .map((item) => item.filename)
                .join(', ')}
              {pullCount > 6 ? ` (+${pullCount - 6} more)` : ''}
            </p>
          </div>

          <Button
            type="button"
            size="sm"
            variant="secondary"
            data-testid="sync-pull-btn"
            disabled={busyMode !== null || !r2Configured}
            onClick={() => void handleSyncPull()}
            className="shrink-0"
          >
            <ArrowDownToLine className="h-3.5 w-3.5" />
            {busyMode === 'pull' ? 'Pulling Files...' : `Sync Pull Missing (${pullCount})`}
          </Button>
        </div>
      )}
    </section>
  );
}

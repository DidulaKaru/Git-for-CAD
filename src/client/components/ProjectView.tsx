import type { PartState } from '@shared/schemas';
import {
  AlertTriangle,
  ArrowLeft,
  Box,
  Boxes,
  CheckCircle2,
  Clock,
  Download,
  FileArchive,
  FileBox,
  FileCode2,
  GitCommitHorizontal,
  GitCompareArrows,
  History,
  Loader2,
  Lock,
  LockOpen,
  Printer,
  RefreshCw,
  ShieldAlert,
  Unlock,
  UploadCloud,
} from 'lucide-react';
import type * as React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { DiffViewer } from '@/components/DiffViewer';
import { LocalSyncPanel } from '@/components/LocalSyncPanel';
import { MeshViewer } from '@/components/MeshViewer';
import { UploadCommitDialog } from '@/components/UploadCommitDialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  api,
  ApiError,
  type CurrentUser,
  type PartDetail,
  type ProjectDetailResponse,
} from '@/lib/api';
import { streamPrintPackZip, triggerBrowserZipDownload } from '@/lib/print-pack';
import { cn, formatBytes, formatRelativeTime, shortHash } from '@/lib/utils';

interface ProjectViewProps {
  projectIdOrSlug: string;
  currentUser: CurrentUser;
  r2Configured: boolean;
  onBack: () => void;
}

function getStateBadge(state: PartState): React.JSX.Element {
  switch (state) {
    case 'SYNCED':
      return (
        <Badge variant="synced" className="font-mono text-[11px]">
          <CheckCircle2 className="h-3 w-3" />
          SYNCED
        </Badge>
      );
    case 'CAD_AHEAD':
      return (
        <Badge variant="cadAhead" className="font-mono text-[11px]">
          <AlertTriangle className="h-3 w-3" />
          CAD_AHEAD
        </Badge>
      );
    case 'MESH_ONLY':
      return (
        <Badge variant="meshOnly" className="font-mono text-[11px]">
          <Printer className="h-3 w-3" />
          MESH_ONLY
        </Badge>
      );
    case 'EMPTY':
    default:
      return (
        <Badge variant="empty" className="font-mono text-[11px]">
          EMPTY
        </Badge>
      );
  }
}

export function ProjectView({
  projectIdOrSlug,
  currentUser,
  r2Configured,
  onBack,
}: ProjectViewProps): React.JSX.Element {
  const [data, setData] = useState<ProjectDetailResponse | null>(null);
  const [selectedSnapshotId, setSelectedSnapshotId] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedPartIds, setSelectedPartIds] = useState<string[]>([]);
  const [bulkLockNote, setBulkLockNote] = useState('');
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);

  const [uploadDialogOpen, setUploadDialogOpen] = useState(false);
  const [forceUnlockTarget, setForceUnlockTarget] = useState<PartDetail | null>(null);

  const [inspectedPartId, setInspectedPartId] = useState<string | null>(null);
  const [diffPartId, setDiffPartId] = useState<string | null>(null);
  const [printPackProgress, setPrintPackProgress] = useState<string | null>(null);
  const viewerContainerRef = useRef<HTMLDivElement | null>(null);

  const loadProject = useCallback(
    async (snapshotId?: string) => {
      setLoading(true);
      setError(null);
      try {
        const res = await api.getProject(projectIdOrSlug, snapshotId);
        setData(res);
        setSelectedPartIds((prev) =>
          prev.filter((id) => res.parts.some((p) => p.id === id)),
        );
      } catch (err) {
        const msg = err instanceof ApiError ? err.message : 'Failed to load project vault.';
        setError(msg);
        toast.error(msg);
      } finally {
        setLoading(false);
      }
    },
    [projectIdOrSlug],
  );

  useEffect(() => {
    setSelectedSnapshotId(undefined);
    setSelectedPartIds([]);
    setInspectedPartId(null);
    setDiffPartId(null);
  }, [projectIdOrSlug]);

  useEffect(() => {
    void loadProject(selectedSnapshotId);
  }, [loadProject, selectedSnapshotId]);

  const isViewingHead = useMemo(() => {
    if (!data) return true;
    if (!selectedSnapshotId) return true;
    return selectedSnapshotId === data.project.latestSnapshotId;
  }, [data, selectedSnapshotId]);

  const metrics = useMemo(() => {
    const parts = data?.parts ?? [];
    const readiness = data?.readiness;
    const totalParts = readiness?.totalParts ?? parts.length;
    const printableSynced =
      readiness?.printableCount ?? parts.filter((p) => p.printableInPack).length;
    const cadAhead =
      readiness?.cadAheadCount ?? parts.filter((p) => p.state === 'CAD_AHEAD').length;
    const activeLocks = parts.filter((p) => p.lock !== null).length;
    const totalPrintableBytes =
      readiness?.totalPrintableBytes ??
      parts
        .filter((p) => p.printableInPack)
        .reduce((sum, p) => sum + (p.meshSizeBytes ?? 0), 0);
    return { totalParts, printableSynced, cadAhead, activeLocks, totalPrintableBytes };
  }, [data]);

  const inspectedPart = useMemo(() => {
    if (!data || !inspectedPartId) return null;
    return data.parts.find((p) => p.id === inspectedPartId && p.meshHash !== null) ?? null;
  }, [data, inspectedPartId]);

  const diffPart = useMemo(() => {
    if (!data || !diffPartId) return null;
    return data.parts.find((p) => p.id === diffPartId && p.meshHash !== null) ?? null;
  }, [data, diffPartId]);

  const selectableParts = useMemo(() => {
    if (!data || !isViewingHead) return [];
    return data.parts.filter(
      (p) => !p.lock || p.lock.lockedById === currentUser.id,
    );
  }, [data, isViewingHead, currentUser.id]);

  function togglePartSelection(partId: string): void {
    setSelectedPartIds((prev) =>
      prev.includes(partId) ? prev.filter((id) => id !== partId) : [...prev, partId],
    );
  }

  function toggleSelectAll(): void {
    if (selectedPartIds.length === selectableParts.length && selectableParts.length > 0) {
      setSelectedPartIds([]);
    } else {
      setSelectedPartIds(selectableParts.map((p) => p.id));
    }
  }

  async function handleAcquireLocks(partIds: string[], note?: string): Promise<void> {
    if (!data || partIds.length === 0) return;
    setBusyAction(`lock:${partIds.join(',')}`);
    try {
      await api.acquireLocks(data.project.id, partIds, note?.trim() || undefined);
      toast.success(
        partIds.length === 1
          ? 'Part checked out'
          : `Atomically checked out ${partIds.length} parts`,
      );
      setSelectedPartIds([]);
      setBulkLockNote('');
      await loadProject(selectedSnapshotId);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Failed to acquire check-out lock.';
      toast.error(msg);
      await loadProject(selectedSnapshotId);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleReleaseLock(partId: string): Promise<void> {
    if (!data) return;
    setBusyAction(`release:${partId}`);
    try {
      await api.releaseLock(data.project.id, partId);
      toast.success('Check-out lock released');
      await loadProject(selectedSnapshotId);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Failed to release lock.';
      toast.error(msg);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleConfirmForceUnlock(): Promise<void> {
    if (!data || !forceUnlockTarget?.lock) return;
    const target = forceUnlockTarget;
    setBusyAction(`force:${target.id}`);
    try {
      await api.forceUnlock(data.project.id, target.id, target.lock?.lockVersion);
      toast.success(`Force-unlocked "${target.partSlug}"`);
      setForceUnlockTarget(null);
      await loadProject(selectedSnapshotId);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Force-unlock failed.';
      toast.error(msg);
      await loadProject(selectedSnapshotId);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleToggleRequiresMesh(part: PartDetail, nextValue: boolean): Promise<void> {
    if (!data) return;
    setBusyAction(`mesh-toggle:${part.id}`);
    try {
      await api.toggleRequiresMesh(data.project.id, part.id, nextValue);
      toast.success(
        nextValue
          ? `${part.partSlug}: printable mesh required`
          : `${part.partSlug}: marked non-printable reference CAD`,
      );
      await loadProject(selectedSnapshotId);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Failed to update requires_mesh.';
      toast.error(msg);
    } finally {
      setBusyAction(null);
    }
  }

  async function handleDownloadSlot(part: PartDetail, slot: 'cad' | 'mesh'): Promise<void> {
    if (!data) return;
    const key = `${part.id}:${slot}`;
    setDownloadingKey(key);
    try {
      const res = await api.getPartDownloadUrl(
        data.project.id,
        part.id,
        slot,
        data.activeSnapshot?.id,
      );
      const anchor = document.createElement('a');
      anchor.href = res.downloadUrl;
      anchor.download = res.filename;
      anchor.rel = 'noopener noreferrer';
      anchor.target = '_blank';
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      toast.success(`Downloading ${res.filename}`);
    } catch (err) {
      const msg = err instanceof ApiError ? err.message : 'Could not generate download URL.';
      toast.error(msg);
    } finally {
      setDownloadingKey(null);
    }
  }

  function handleInspectPartMesh(part: PartDetail): void {
    if (!part.meshHash) return;
    setDiffPartId(null);
    setInspectedPartId(part.id);
    requestAnimationFrame(() => {
      viewerContainerRef.current?.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
      });
    });
  }

  function handleOpenPartDiff(part: PartDetail): void {
    if (!part.meshHash) return;
    setInspectedPartId(null);
    setDiffPartId(part.id);
    requestAnimationFrame(() => {
      viewerContainerRef.current?.scrollIntoView({
        behavior: 'smooth',
        block: 'nearest',
      });
    });
  }

  async function handleDownloadPrintPack(): Promise<void> {
    if (!data || printPackProgress !== null) return;
    setPrintPackProgress('Preparing Print Pack manifest...');
    try {
      const pack = await api.getPrintPack(data.project.id, {
        snapshotId: data.activeSnapshot?.id,
      });

      const result = await streamPrintPackZip(pack, {
        onProgress: ({ completedFiles, totalFiles, currentFilename }) => {
          setPrintPackProgress(
            `Zipping ${completedFiles}/${totalFiles}: ${currentFilename}...`,
          );
        },
      });

      triggerBrowserZipDownload(result.blob, result.archiveFilename);

      toast.success(
        `Downloaded ${result.archiveFilename} (${result.fileCount} printable ${
          result.fileCount === 1 ? 'mesh' : 'meshes'
        })`,
      );

      if (pack.blockedParts.length > 0) {
        const slugs = pack.blockedParts
          .slice(0, 4)
          .map((item) => item.partSlug)
          .join(', ');
        const more =
          pack.blockedParts.length > 4 ? ` (+${pack.blockedParts.length - 4} more)` : '';
        toast.warning(
          `Withheld ${pack.blockedParts.length} CAD_AHEAD ${
            pack.blockedParts.length === 1 ? 'part' : 'parts'
          } with outdated or missing meshes: ${slugs}${more}`,
        );
      }
    } catch (err) {
      const msg =
        err instanceof ApiError || err instanceof Error
          ? err.message
          : 'Failed to stream Print Pack (.zip) from Cloudflare R2.';
      toast.error(msg);
    } finally {
      setPrintPackProgress(null);
    }
  }

  if (loading && !data) {
    return (
      <div className="space-y-4">
        <div className="h-20 animate-pulse rounded-lg border border-zinc-800 bg-zinc-900/50" />
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[1, 2, 3, 4].map((i) => (
            <div
              key={i}
              className="h-20 animate-pulse rounded-lg border border-zinc-800 bg-zinc-900/40"
            />
          ))}
        </div>
        <div className="h-64 animate-pulse rounded-lg border border-zinc-800 bg-zinc-900/40" />
      </div>
    );
  }

  if (error && !data) {
    return (
      <Card className="border-red-500/30 bg-red-500/5">
        <CardContent className="flex flex-col items-center justify-center gap-3 py-12 text-center">
          <AlertTriangle className="h-8 w-8 text-red-400" />
          <p className="text-sm text-red-300">{error}</p>
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={onBack}>
              <ArrowLeft className="h-4 w-4" />
              Back to Projects
            </Button>
            <Button type="button" onClick={() => void loadProject(selectedSnapshotId)}>
              Retry
            </Button>
          </div>
        </CardContent>
      </Card>
    );
  }

  if (!data) return <></>;

  const { project, activeSnapshot, snapshots, parts } = data;
  const nextVersionNumber = project.latestVersionNumber + 1;

  return (
    <div className="space-y-6">
      {/* Top Header & Snapshot Controls */}
      <div className="flex flex-col gap-4 border-b border-zinc-800/80 pb-5 lg:flex-row lg:items-start lg:justify-between">
        <div className="space-y-2">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-400 hover:text-zinc-100 cursor-pointer"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            All Assembly Vaults
          </button>

          <div className="flex flex-wrap items-center gap-2.5">
            <h1 className="text-2xl font-bold tracking-tight text-zinc-100">{project.name}</h1>
            <span className="rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 font-mono text-xs text-zinc-400">
              {project.slug}
            </span>
            <Badge
              variant={activeSnapshot ? 'synced' : 'empty'}
              className="font-mono text-xs"
            >
              {activeSnapshot ? `v${activeSnapshot.versionNumber}` : 'v0'}
            </Badge>
            {isViewingHead ? (
              <Badge variant="outline" className="text-[11px] text-emerald-400 border-emerald-500/30">
                HEAD
              </Badge>
            ) : (
              <Badge variant="cadAhead" className="text-[11px]">
                <History className="h-3 w-3" />
                Historical Snapshot (Read-Only)
              </Badge>
            )}
          </div>

          {project.description && (
            <p className="max-w-2xl text-sm text-zinc-400">{project.description}</p>
          )}

          {activeSnapshot && (
            <div className="flex flex-wrap items-center gap-3 text-xs text-zinc-400">
              <span className="inline-flex items-center gap-1.5 text-zinc-300">
                <GitCommitHorizontal className="h-3.5 w-3.5 text-emerald-400" />
                {activeSnapshot.message}
              </span>
              <span className="text-zinc-600">•</span>
              <span>by {activeSnapshot.authorName}</span>
              <span className="text-zinc-600">•</span>
              <span className="inline-flex items-center gap-1">
                <Clock className="h-3 w-3" />
                {formatRelativeTime(activeSnapshot.createdAt)}
              </span>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {snapshots.length > 0 && (
            <div className="flex items-center gap-1.5">
              <label htmlFor="snapshot-switcher" className="sr-only">
                Snapshot Revision
              </label>
              <select
                id="snapshot-switcher"
                value={selectedSnapshotId ?? project.latestSnapshotId ?? ''}
                onChange={(e) => {
                  const val = e.target.value;
                  setSelectedSnapshotId(
                    val === project.latestSnapshotId ? undefined : val,
                  );
                }}
                className="h-9 rounded-md border border-zinc-800 bg-zinc-900 px-3 font-mono text-xs text-zinc-200 focus-ring"
              >
                {snapshots.map((snap) => (
                  <option key={snap.id} value={snap.id}>
                    v{snap.versionNumber}
                    {snap.id === project.latestSnapshotId ? ' (HEAD)' : ''} —{' '}
                    {snap.message.slice(0, 36)}
                  </option>
                ))}
              </select>

              {!isViewingHead && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => setSelectedSnapshotId(undefined)}
                >
                  Return to HEAD
                </Button>
              )}
            </div>
          )}

          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void loadProject(selectedSnapshotId)}
            disabled={loading}
          >
            <RefreshCw className={loading ? 'h-3.5 w-3.5 animate-spin' : 'h-3.5 w-3.5'} />
            Refresh
          </Button>

          <Tooltip>
            <TooltipTrigger asChild>
              <span>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={
                    !r2Configured ||
                    metrics.printableSynced === 0 ||
                    printPackProgress !== null
                  }
                  onClick={() => void handleDownloadPrintPack()}
                >
                  {printPackProgress !== null ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
                      <span className="font-mono text-xs">{printPackProgress}</span>
                    </>
                  ) : (
                    <>
                      <FileArchive className="h-4 w-4 text-emerald-400" />
                      Download Print Pack (.zip)
                    </>
                  )}
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent>
              {!r2Configured
                ? 'Configure Cloudflare R2 presigned URL credentials to stream Print Pack archives.'
                : metrics.printableSynced === 0
                  ? metrics.cadAhead > 0
                    ? 'No synced printable meshes available — all printable parts are currently CAD_AHEAD.'
                    : 'No synced printable meshes (.stl / .3mf) committed in this snapshot yet.'
                  : metrics.cadAhead > 0
                    ? `Streams ${metrics.printableSynced} synced printable ${
                        metrics.printableSynced === 1 ? 'mesh' : 'meshes'
                      } (${formatBytes(metrics.totalPrintableBytes)}) directly from R2; ${
                        metrics.cadAhead
                      } CAD_AHEAD ${
                        metrics.cadAhead === 1 ? 'part' : 'parts'
                      } will be withheld.`
                    : `Stream ${metrics.printableSynced} synced printable ${
                        metrics.printableSynced === 1 ? 'mesh' : 'meshes'
                      } (${formatBytes(metrics.totalPrintableBytes)}) directly from R2 into a flat .zip`}
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <span>
                <Button
                  type="button"
                  disabled={!isViewingHead}
                  onClick={() => setUploadDialogOpen(true)}
                >
                  <UploadCloud className="h-4 w-4" />
                  Stage &amp; Commit Revision
                </Button>
              </span>
            </TooltipTrigger>
            {!isViewingHead && (
              <TooltipContent>
                Switch back to HEAD to stage and commit a new revision.
              </TooltipContent>
            )}
          </Tooltip>
        </div>
      </div>

      {/* R2 Configuration Warning */}
      {!r2Configured && (
        <div className="flex items-start gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-300">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          <div>
            <p className="font-semibold text-amber-200">
              Cloudflare R2 Presigned URLs Are Not Configured
            </p>
            <p className="mt-0.5 text-amber-300/80">
              Set <code className="font-mono">R2_ACCOUNT_ID</code>,{' '}
              <code className="font-mono">R2_ACCESS_KEY_ID</code>,{' '}
              <code className="font-mono">R2_SECRET_ACCESS_KEY</code>, and{' '}
              <code className="font-mono">R2_BUCKET_NAME</code> in Worker secrets /{' '}
              <code className="font-mono">.dev.vars</code> to stream CAD and mesh binaries directly
              to/from R2.
            </p>
          </div>
        </div>
      )}

      {/* Summary Metrics Bar */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <MetricTile
          label="Total Logical Parts"
          value={metrics.totalParts}
          icon={<Boxes className="h-4 w-4 text-zinc-400" />}
        />
        <MetricTile
          label="Printable Synced"
          value={metrics.printableSynced}
          icon={<Printer className="h-4 w-4 text-emerald-400" />}
          accent="emerald"
        />
        <MetricTile
          label="CAD_AHEAD Drift Warnings"
          value={metrics.cadAhead}
          icon={<AlertTriangle className="h-4 w-4 text-amber-400" />}
          accent={metrics.cadAhead > 0 ? 'amber' : undefined}
        />
        <MetricTile
          label="Checked-Out Locks"
          value={metrics.activeLocks}
          icon={<Lock className="h-4 w-4 text-sky-400" />}
          accent={metrics.activeLocks > 0 ? 'sky' : undefined}
        />
      </div>

      {/* Zero-Install Local Directory Sync & Live Ctrl+S Watcher */}
      <LocalSyncPanel
        projectId={project.id}
        projectSlug={project.slug}
        nextVersionNumber={nextVersionNumber}
        remoteParts={parts}
        currentUserId={currentUser.id}
        r2Configured={r2Configured}
        isViewingHead={isViewingHead}
        onSyncCompleted={() => loadProject(selectedSnapshotId)}
      />

      {/* Snapshot History Quick Strip */}
      {snapshots.length > 1 && (
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          <span className="shrink-0 text-xs font-medium text-zinc-500">Revisions:</span>
          {snapshots.slice(0, 8).map((snap) => {
            const isActive = snap.id === activeSnapshot?.id;
            const isHead = snap.id === project.latestSnapshotId;
            return (
              <button
                key={snap.id}
                type="button"
                onClick={() => setSelectedSnapshotId(isHead ? undefined : snap.id)}
                className={cn(
                  'inline-flex shrink-0 items-center gap-1.5 rounded-md border px-2.5 py-1 font-mono text-xs transition-colors cursor-pointer',
                  isActive
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : 'border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:border-zinc-700 hover:text-zinc-200',
                )}
              >
                <span>v{snap.versionNumber}</span>
                {isHead && <span className="text-[10px] text-emerald-400">HEAD</span>}
              </button>
            );
          })}
        </div>
      )}

      {/* Bulk Multi-Part Check-Out Bar */}
      {isViewingHead && parts.length > 0 && (
        <div className="flex flex-col gap-3 rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-center gap-3">
            <label className="inline-flex items-center gap-2 text-xs text-zinc-300 cursor-pointer">
              <input
                type="checkbox"
                checked={
                  selectableParts.length > 0 &&
                  selectedPartIds.length === selectableParts.length
                }
                disabled={selectableParts.length === 0}
                onChange={toggleSelectAll}
                className="h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-emerald-500 cursor-pointer"
              />
              <span>
                Select available parts ({selectedPartIds.length} / {selectableParts.length})
              </span>
            </label>
          </div>

          {selectedPartIds.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={bulkLockNote}
                onChange={(e) => setBulkLockNote(e.target.value)}
                placeholder="Optional lock note (e.g. widening bolt holes)"
                className="h-8 w-64 text-xs"
                maxLength={200}
              />
              <Button
                type="button"
                size="sm"
                disabled={busyAction !== null}
                onClick={() => void handleAcquireLocks(selectedPartIds, bulkLockNote)}
              >
                <Lock className="h-3.5 w-3.5" />
                Check Out Selected ({selectedPartIds.length})
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Persistent Demand-Framed 3D Viewport Panel (Single WebGL Context: Diff OR Inspector) */}
      {diffPart ? (
        <div ref={viewerContainerRef}>
          <DiffViewer
            projectId={project.id}
            activeSnapshotId={activeSnapshot?.id}
            part={diffPart}
            onClose={() => setDiffPartId(null)}
          />
        </div>
      ) : inspectedPart ? (
        <div ref={viewerContainerRef}>
          <MeshViewer
            projectId={project.id}
            snapshotId={activeSnapshot?.id}
            part={inspectedPart}
            onClose={() => setInspectedPartId(null)}
          />
        </div>
      ) : null}

      {/* Parts Manifest Table / List */}
      {parts.length === 0 ? (
        <Card className="border-dashed border-zinc-800 bg-zinc-900/30">
          <CardContent className="flex flex-col items-center justify-center py-14 text-center">
            <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-400">
              <Boxes className="h-5 w-5" />
            </div>
            <h2 className="text-base font-medium text-zinc-200">
              No parts committed to this vault yet
            </h2>
            <p className="mt-1 max-w-md text-sm text-zinc-400">
              Drop your <code className="font-mono">.sldprt</code>,{' '}
              <code className="font-mono">.sldasm</code>, <code className="font-mono">.step</code>
              , and printable <code className="font-mono">.stl/.3mf</code> files to create
              snapshot <span className="font-mono text-zinc-200">v1</span>.
            </p>
            {isViewingHead && (
              <Button
                type="button"
                className="mt-5"
                onClick={() => setUploadDialogOpen(true)}
              >
                <UploadCloud className="h-4 w-4" />
                Stage &amp; Commit v1
              </Button>
            )}
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {parts.map((part) => {
            const isSelected = selectedPartIds.includes(part.id);
            const lockedByMe = part.lock?.lockedById === currentUser.id;
            const lockedByOther = Boolean(part.lock && part.lock.lockedById !== currentUser.id);
            const canSelect = isViewingHead && !lockedByOther;

            return (
              <div
                key={part.id}
                className={cn(
                  'rounded-lg border bg-zinc-900/60 p-4 transition-colors',
                  isSelected
                    ? 'border-emerald-500/50 bg-emerald-500/5'
                    : part.state === 'CAD_AHEAD'
                      ? 'border-amber-500/30'
                      : 'border-zinc-800/80',
                  (inspectedPart?.id === part.id || diffPart?.id === part.id) &&
                    'ring-1 ring-emerald-500/40',
                )}
              >
                <div className="flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between">
                  {/* Left: Checkbox + Canonical Slug + State Badge */}
                  <div className="flex items-start gap-3 min-w-0 xl:w-64 shrink-0">
                    {isViewingHead && (
                      <input
                        type="checkbox"
                        checked={isSelected}
                        disabled={!canSelect}
                        onChange={() => togglePartSelection(part.id)}
                        aria-label={`Select ${part.partSlug}`}
                        className="mt-1 h-4 w-4 rounded border-zinc-700 bg-zinc-950 accent-emerald-500 disabled:opacity-30 cursor-pointer"
                      />
                    )}
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="truncate font-mono text-sm font-semibold text-zinc-100">
                          {part.partSlug}
                        </span>
                        {part.isAssembly && (
                          <Badge
                            variant="outline"
                            className="font-mono text-[10px] text-sky-300 border-sky-500/30"
                          >
                            .sldasm
                          </Badge>
                        )}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        {getStateBadge(part.state)}
                        {part.printableInPack && (
                          <span className="font-mono text-[10px] text-emerald-400/80">
                            Print Pack Ready
                          </span>
                        )}
                      </div>

                      {part.state === 'CAD_AHEAD' && (
                        <p className="text-[11px] font-medium text-amber-400">
                          {part.blockReason === 'MISSING_MESH' || !part.meshHash
                            ? 'Missing printable mesh — excluded from Print Pack'
                            : 'Mesh outdated — excluded from Print Pack'}
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Middle: Two-Slot Display (CAD Slot + Mesh Slot) */}
                  <div className="grid flex-1 gap-2.5 sm:grid-cols-2">
                    {/* CAD Slot */}
                    <div className="flex items-center justify-between gap-2 rounded-md border border-zinc-800/80 bg-zinc-950/70 px-3 py-2">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-1.5 text-[11px] uppercase tracking-wider text-zinc-500">
                          <FileCode2 className="h-3 w-3" />
                          <span>CAD Source</span>
                          {part.cadVersion !== null && (
                            <span className="font-mono text-zinc-300">v{part.cadVersion}</span>
                          )}
                        </div>
                        {part.cadHash && part.cadFilename ? (
                          <>
                            <p
                              className="truncate font-mono text-xs text-zinc-100"
                              title={part.cadFilename}
                            >
                              {part.cadFilename}
                            </p>
                            <p className="font-mono text-[11px] text-zinc-500">
                              {shortHash(part.cadHash)} • {formatBytes(part.cadSizeBytes)}
                            </p>
                          </>
                        ) : (
                          <p className="text-xs text-zinc-500">No CAD file</p>
                        )}
                      </div>

                      {part.cadHash && (
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={downloadingKey === `${part.id}:cad`}
                          onClick={() => void handleDownloadSlot(part, 'cad')}
                          title={`Download ${part.cadFilename ?? 'CAD file'}`}
                        >
                          <Download className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>

                    {/* Mesh Slot */}
                    <div className="flex items-center justify-between gap-2 rounded-md border border-zinc-800/80 bg-zinc-950/70 px-3 py-2">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-1.5 text-[11px] uppercase tracking-wider text-zinc-500">
                          <FileBox className="h-3 w-3" />
                          <span>Printable Mesh</span>
                          {part.requiresMesh && part.meshVersion !== null && (
                            <span className="font-mono text-zinc-300">v{part.meshVersion}</span>
                          )}
                        </div>
                        {!part.requiresMesh ? (
                          <p className="text-xs text-zinc-400">
                            Reference / Assembly (No Mesh Required)
                          </p>
                        ) : part.meshHash && part.meshFilename ? (
                          <>
                            <p
                              className="truncate font-mono text-xs text-zinc-100"
                              title={part.meshFilename}
                            >
                              {part.meshFilename}
                            </p>
                            <p className="font-mono text-[11px] text-zinc-500">
                              {shortHash(part.meshHash)} • {formatBytes(part.meshSizeBytes)}
                            </p>
                          </>
                        ) : (
                          <p className="text-xs text-amber-400">Missing printable mesh</p>
                        )}
                      </div>

                      {part.meshHash && (
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            type="button"
                            size="xs"
                            variant={inspectedPart?.id === part.id ? 'secondary' : 'outline'}
                            className={cn(
                              inspectedPart?.id === part.id &&
                                'border-emerald-500/40 text-emerald-300',
                            )}
                            onClick={() => handleInspectPartMesh(part)}
                            title={`Inspect ${part.meshFilename ?? part.partSlug} in 3D WebGL viewer`}
                          >
                            <Box className="h-3.5 w-3.5 text-emerald-400" />
                            <span>
                              {inspectedPart?.id === part.id ? 'Inspecting' : 'Inspect 3D'}
                            </span>
                          </Button>
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <span>
                                <Button
                                  type="button"
                                  size="xs"
                                  variant={diffPart?.id === part.id ? 'secondary' : 'outline'}
                                  disabled={snapshots.length < 2}
                                  className={cn(
                                    diffPart?.id === part.id &&
                                      'border-emerald-500/40 text-emerald-300',
                                  )}
                                  onClick={() => handleOpenPartDiff(part)}
                                >
                                  <GitCompareArrows className="h-3.5 w-3.5 text-emerald-400" />
                                  <span>3D Diff</span>
                                </Button>
                              </span>
                            </TooltipTrigger>
                            <TooltipContent>
                              {snapshots.length < 2
                                ? 'Commit at least 2 snapshots (v1 → v2) to compare 3D mesh revisions.'
                                : `Compare ${part.meshFilename ?? part.partSlug} 3D geometry across snapshots`}
                            </TooltipContent>
                          </Tooltip>
                          <Button
                            type="button"
                            size="xs"
                            variant="outline"
                            disabled={downloadingKey === `${part.id}:mesh`}
                            onClick={() => void handleDownloadSlot(part, 'mesh')}
                            title={`Download ${part.meshFilename ?? 'Mesh file'}`}
                          >
                            <Download className="h-3.5 w-3.5" />
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Right: requires_mesh Toggle & Non-Expiring Lock Controls */}
                  <div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800/70 pt-3 xl:w-auto xl:justify-end xl:border-t-0 xl:pt-0">
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <div className="flex items-center gap-2 rounded-md border border-zinc-800/80 bg-zinc-950/50 px-2.5 py-1.5">
                          <span className="text-[11px] text-zinc-400">Requires Mesh</span>
                          <Switch
                            checked={part.requiresMesh}
                            disabled={
                              !isViewingHead ||
                              part.isAssembly ||
                              busyAction === `mesh-toggle:${part.id}`
                            }
                            onCheckedChange={(checked) =>
                              void handleToggleRequiresMesh(part, checked)
                            }
                          />
                        </div>
                      </TooltipTrigger>
                      <TooltipContent>
                        {!isViewingHead
                          ? 'Read-only historical snapshot'
                          : part.isAssembly
                            ? 'SolidWorks assemblies (.sldasm) always have requires_mesh = false.'
                            : 'Toggle off for non-printable reference CAD (e.g. motors, bearings).'}
                      </TooltipContent>
                    </Tooltip>

                    {!isViewingHead ? (
                      <Badge variant="outline" className="text-[11px] text-zinc-500">
                        Read-only snapshot
                      </Badge>
                    ) : !part.lock ? (
                      <Button
                        type="button"
                        size="xs"
                        variant="secondary"
                        disabled={busyAction !== null}
                        onClick={() => void handleAcquireLocks([part.id])}
                      >
                        <Lock className="h-3.5 w-3.5" />
                        Check Out
                      </Button>
                    ) : lockedByMe ? (
                      <div className="flex items-center gap-2">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Badge variant="synced" className="text-[11px]">
                              <Lock className="h-3 w-3" />
                              Checked Out by You
                            </Badge>
                          </TooltipTrigger>
                          <TooltipContent>
                            Checked out {formatRelativeTime(part.lock.lockedAt)}
                            {part.lock.note ? ` — "${part.lock.note}"` : ''}
                          </TooltipContent>
                        </Tooltip>
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          disabled={busyAction !== null}
                          onClick={() => void handleReleaseLock(part.id)}
                        >
                          <LockOpen className="h-3.5 w-3.5" />
                          Release
                        </Button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <Tooltip>
                          <TooltipTrigger asChild>
                            <Badge variant="cadAhead" className="text-[11px]">
                              <Lock className="h-3 w-3" />
                              Locked by {part.lock.lockedByName}
                            </Badge>
                          </TooltipTrigger>
                          <TooltipContent>
                            Locked {formatRelativeTime(part.lock.lockedAt)} ({part.lock.lockedByEmail})
                            {part.lock.note ? ` — "${part.lock.note}"` : ''}
                          </TooltipContent>
                        </Tooltip>
                        <Button
                          type="button"
                          size="xs"
                          variant="destructive"
                          disabled={busyAction !== null}
                          onClick={() => setForceUnlockTarget(part)}
                        >
                          <Unlock className="h-3.5 w-3.5" />
                          Force-Unlock
                        </Button>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Stage & Commit Revision Dialog */}
      <UploadCommitDialog
        open={uploadDialogOpen}
        onOpenChange={setUploadDialogOpen}
        projectId={project.id}
        projectSlug={project.slug}
        nextVersionNumber={nextVersionNumber}
        existingParts={parts}
        currentUserId={currentUser.id}
        r2Configured={r2Configured}
        onCommitted={() => loadProject(undefined)}
      />

      {/* Explicit Manual Force-Unlock Confirmation Dialog */}
      <Dialog
        open={forceUnlockTarget !== null}
        onOpenChange={(open) => {
          if (!open && !busyAction?.startsWith('force:')) {
            setForceUnlockTarget(null);
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-amber-400">
              <ShieldAlert className="h-5 w-5" />
              Force-Unlock Stale Check-Out?
            </DialogTitle>
            <DialogDescription className="pt-1 leading-relaxed">
              Check-out locks never auto-expire so designers never lose ownership overnight.
              Force-unlocking{' '}
              <span className="font-mono font-semibold text-zinc-200">
                {forceUnlockTarget?.partSlug}
              </span>{' '}
              will immediately break{' '}
              <span className="font-medium text-zinc-200">
                {forceUnlockTarget?.lock?.lockedByName}
              </span>
              &apos;s lock (for example, if they are offline or on vacation).
            </DialogDescription>
          </DialogHeader>

          {forceUnlockTarget?.lock && (
            <div className="rounded-md border border-zinc-800 bg-zinc-900/70 p-3 text-xs text-zinc-400 space-y-1">
              <p>
                <span className="text-zinc-500">Lock holder:</span>{' '}
                <span className="text-zinc-200">
                  {forceUnlockTarget.lock.lockedByName} ({forceUnlockTarget.lock.lockedByEmail})
                </span>
              </p>
              <p>
                <span className="text-zinc-500">Checked out:</span>{' '}
                {formatRelativeTime(forceUnlockTarget.lock.lockedAt)}
              </p>
              {forceUnlockTarget.lock.note && (
                <p>
                  <span className="text-zinc-500">Note:</span> &ldquo;
                  {forceUnlockTarget.lock.note}&rdquo;
                </p>
              )}
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busyAction?.startsWith('force:')}
              onClick={() => setForceUnlockTarget(null)}
            >
              Keep Lock
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={busyAction?.startsWith('force:')}
              onClick={() => void handleConfirmForceUnlock()}
            >
              <Unlock className="h-4 w-4" />
              {busyAction?.startsWith('force:')
                ? 'Breaking Lock...'
                : 'Break Lock (Force-Unlock)'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

interface MetricTileProps {
  label: string;
  value: number;
  icon: React.ReactNode;
  accent?: 'emerald' | 'amber' | 'sky';
}

function MetricTile({ label, value, icon, accent }: MetricTileProps): React.JSX.Element {
  return (
    <div
      className={cn(
        'rounded-lg border bg-zinc-900/60 px-4 py-3',
        accent === 'amber'
          ? 'border-amber-500/30 bg-amber-500/5'
          : accent === 'emerald'
            ? 'border-emerald-500/20'
            : accent === 'sky'
              ? 'border-sky-500/20'
              : 'border-zinc-800/80',
      )}
    >
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium text-zinc-400">{label}</span>
        {icon}
      </div>
      <p className="mt-1.5 font-mono text-2xl font-bold tracking-tight text-zinc-100">{value}</p>
    </div>
  );
}

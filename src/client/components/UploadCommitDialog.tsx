import {
  ALL_SUPPORTED_EXTENSIONS,
  CAD_EXTENSIONS,
  classifyFileSlot,
  derivePartSlug,
  isSolidWorksAssembly,
  isSolidWorksTempFile,
  MESH_EXTENSIONS,
  type CommitPartChange,
} from '@shared/schemas';
import {
  AlertTriangle,
  CheckCircle2,
  FileBox,
  FileCode2,
  FolderUp,
  Lock,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import type * as React from 'react';
import { useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { api, ApiError, type PartDetail } from '@/lib/api';
import { hashFileSha256, uploadFileToPresignedUrl } from '@/lib/hash';
import { cn, formatBytes, shortHash } from '@/lib/utils';

type SlotStageStatus =
  | 'staged'
  | 'hashing'
  | 'hashed'
  | 'deduplicated'
  | 'uploading'
  | 'uploaded'
  | 'error';

interface StagedFileSlot {
  file: File;
  status: SlotStageStatus;
  sha256: string | null;
  progress: number;
  error?: string;
}

interface StagedPart {
  partSlug: string;
  cad: StagedFileSlot | null;
  mesh: StagedFileSlot | null;
  requiresMesh: boolean;
  requiresMeshTouched: boolean;
}

interface UploadCommitDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  projectSlug: string;
  nextVersionNumber: number;
  existingParts: PartDetail[];
  currentUserId: string;
  r2Configured: boolean;
  onCommitted: () => Promise<void> | void;
}

const ACCEPT_ALL = ALL_SUPPORTED_EXTENSIONS.join(',');
const ACCEPT_CAD = CAD_EXTENSIONS.join(',');
const ACCEPT_MESH = MESH_EXTENSIONS.join(',');

function makeEmptySlot(file: File): StagedFileSlot {
  return {
    file,
    status: 'staged',
    sha256: null,
    progress: 0,
  };
}

export function UploadCommitDialog({
  open,
  onOpenChange,
  projectId,
  projectSlug,
  nextVersionNumber,
  existingParts,
  currentUserId,
  r2Configured,
  onCommitted,
}: UploadCommitDialogProps): React.JSX.Element {
  const [stagedParts, setStagedParts] = useState<StagedPart[]>([]);
  const [commitMessage, setCommitMessage] = useState('');
  const [isDragging, setIsDragging] = useState(false);
  const [ignoredTempFiles, setIgnoredTempFiles] = useState<string[]>([]);
  const [ignoredOtherFiles, setIgnoredOtherFiles] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [pipelineStage, setPipelineStage] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const bulkInputRef = useRef<HTMLInputElement | null>(null);

  const existingBySlug = useMemo(() => {
    const map = new Map<string, PartDetail>();
    for (const part of existingParts) {
      map.set(part.partSlug, part);
    }
    return map;
  }, [existingParts]);

  function resetAll(): void {
    setStagedParts([]);
    setCommitMessage('');
    setIgnoredTempFiles([]);
    setIgnoredOtherFiles([]);
    setPipelineStage(null);
    setSubmitError(null);
    setIsDragging(false);
  }

  function ingestFiles(files: FileList | File[], forcedTarget?: { partSlug: string; slot: 'cad' | 'mesh' }): void {
    const list = Array.from(files);
    if (list.length === 0) return;

    const newTempFiles: string[] = [];
    const newUnsupported: string[] = [];

    setStagedParts((prev) => {
      const bySlug = new Map<string, StagedPart>();
      for (const item of prev) {
        bySlug.set(item.partSlug, { ...item });
      }

      for (const file of list) {
        // Rule 4 (AGENTS.md): explicitly ignore SolidWorks `~$` temporary lock files
        if (isSolidWorksTempFile(file.name)) {
          newTempFiles.push(file.name);
          continue;
        }

        const detectedSlot = classifyFileSlot(file.name);
        if (!detectedSlot) {
          newUnsupported.push(file.name);
          continue;
        }

        if (forcedTarget && detectedSlot !== forcedTarget.slot) {
          newUnsupported.push(`${file.name} (expected ${forcedTarget.slot.toUpperCase()} file)`);
          continue;
        }

        const slug = forcedTarget ? forcedTarget.partSlug : derivePartSlug(file.name);
        if (!slug) {
          newUnsupported.push(file.name);
          continue;
        }

        const existingPart = existingBySlug.get(slug);
        const current = bySlug.get(slug) ?? {
          partSlug: slug,
          cad: null,
          mesh: null,
          requiresMesh: existingPart ? existingPart.requiresMesh : true,
          requiresMeshTouched: false,
        };

        if (detectedSlot === 'cad') {
          current.cad = makeEmptySlot(file);
          if (isSolidWorksAssembly(file.name)) {
            current.requiresMesh = false;
          } else if (!current.requiresMeshTouched && !existingPart) {
            current.requiresMesh = true;
          }
        } else {
          current.mesh = makeEmptySlot(file);
        }

        bySlug.set(slug, current);
      }

      return Array.from(bySlug.values());
    });

    if (newTempFiles.length > 0) {
      setIgnoredTempFiles((prev) => Array.from(new Set([...prev, ...newTempFiles])));
      toast.warning(
        `Ignored ${newTempFiles.length} SolidWorks temporary lock file(s) starting with ~$`,
      );
    }

    if (newUnsupported.length > 0) {
      setIgnoredOtherFiles((prev) => Array.from(new Set([...prev, ...newUnsupported])));
      toast.warning(`Skipped unsupported file(s): ${newUnsupported.join(', ')}`);
    }
  }

  function updateSlotStatus(
    partSlug: string,
    slot: 'cad' | 'mesh',
    patch: Partial<StagedFileSlot>,
  ): void {
    setStagedParts((prev) =>
      prev.map((part) => {
        if (part.partSlug !== partSlug) return part;
        const target = part[slot];
        if (!target) return part;
        return {
          ...part,
          [slot]: { ...target, ...patch },
        };
      }),
    );
  }

  function removeSlot(partSlug: string, slot: 'cad' | 'mesh'): void {
    setStagedParts((prev) =>
      prev
        .map((part) => {
          if (part.partSlug !== partSlug) return part;
          const updated = { ...part, [slot]: null };
          if (slot === 'cad' && !updated.requiresMeshTouched) {
            const existing = existingBySlug.get(partSlug);
            updated.requiresMesh = existing ? existing.requiresMesh : true;
          }
          return updated;
        })
        .filter((part) => part.cad !== null || part.mesh !== null),
    );
  }

  function removePart(partSlug: string): void {
    setStagedParts((prev) => prev.filter((p) => p.partSlug !== partSlug));
  }

  function toggleStagedRequiresMesh(partSlug: string, checked: boolean): void {
    setStagedParts((prev) =>
      prev.map((part) => {
        if (part.partSlug !== partSlug) return part;
        return {
          ...part,
          requiresMesh: checked,
          requiresMeshTouched: true,
        };
      }),
    );
  }

  const conflictingLocks = useMemo(() => {
    return stagedParts
      .map((staged) => {
        const existing = existingBySlug.get(staged.partSlug);
        if (existing?.lock && existing.lock.lockedById !== currentUserId) {
          return { partSlug: staged.partSlug, lockedByName: existing.lock.lockedByName };
        }
        return null;
      })
      .filter((x): x is { partSlug: string; lockedByName: string } => x !== null);
  }, [stagedParts, existingBySlug, currentUserId]);

  async function handleCommit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setSubmitError(null);

    const trimmedMessage = commitMessage.trim();
    if (!trimmedMessage) {
      setSubmitError('Please enter a commit message describing this revision.');
      return;
    }

    if (stagedParts.length === 0) {
      setSubmitError('Stage at least one CAD or Mesh file to commit.');
      return;
    }

    if (conflictingLocks.length > 0) {
      const names = conflictingLocks
        .map((c) => `${c.partSlug} (locked by ${c.lockedByName})`)
        .join(', ');
      setSubmitError(`Cannot commit parts checked out by another teammate: ${names}`);
      return;
    }

    setSubmitting(true);
    try {
      // 1. Compute SHA-256 locally in the browser for all staged files
      setPipelineStage('Computing SHA-256 checksums in browser...');
      const slotsToProcess: Array<{
        partSlug: string;
        slot: 'cad' | 'mesh';
        file: File;
        sha256: string;
      }> = [];

      for (const part of stagedParts) {
        for (const slotName of ['cad', 'mesh'] as const) {
          const slotObj = part[slotName];
          if (!slotObj) continue;

          updateSlotStatus(part.partSlug, slotName, { status: 'hashing', error: undefined });
          const sha256 = await hashFileSha256(slotObj.file);
          updateSlotStatus(part.partSlug, slotName, { status: 'hashed', sha256, progress: 0 });
          slotsToProcess.push({
            partSlug: part.partSlug,
            slot: slotName,
            file: slotObj.file,
            sha256,
          });
        }
      }

      // 2. Query /api/blobs/presign-upload with deduplicated hashes
      setPipelineStage('Checking R2 deduplication ledger & requesting presigned URLs...');
      const uniqueFilesByHash = new Map<string, File>();
      for (const item of slotsToProcess) {
        if (!uniqueFilesByHash.has(item.sha256)) {
          uniqueFilesByHash.set(item.sha256, item.file);
        }
      }

      const presignPayload = Array.from(uniqueFilesByHash.entries()).map(([sha256, file]) => ({
        sha256,
        filename: file.name,
        sizeBytes: file.size,
        contentType: file.type || 'application/octet-stream',
      }));

      const { uploads } = await api.presignUploads({ files: presignPayload });
      const presignByHash = new Map(uploads.map((u) => [u.sha256, u]));

      // 3. Stream only non-existing blobs directly to Cloudflare R2
      const newlyUploadedHashes = new Set<string>();

      for (const item of slotsToProcess) {
        const presign = presignByHash.get(item.sha256);
        if (!presign) {
          throw new Error(`Missing presign entry for ${item.file.name}`);
        }

        if (presign.alreadyExists || newlyUploadedHashes.has(item.sha256)) {
          updateSlotStatus(item.partSlug, item.slot, {
            status: 'deduplicated',
            progress: 100,
          });
          continue;
        }

        if (!presign.uploadUrl) {
          throw new Error(
            r2Configured
              ? `No presigned upload URL returned for "${item.file.name}".`
              : 'Cloudflare R2 is not configured on this Worker. Set R2 credentials in .dev.vars or Worker secrets.',
          );
        }

        setPipelineStage(`Streaming ${item.file.name} directly to R2...`);
        updateSlotStatus(item.partSlug, item.slot, { status: 'uploading', progress: 0 });

        await uploadFileToPresignedUrl({
          uploadUrl: presign.uploadUrl,
          file: item.file,
          headers: presign.headers,
          onProgress: (percent) => {
            updateSlotStatus(item.partSlug, item.slot, { progress: percent });
          },
        });

        newlyUploadedHashes.add(item.sha256);
        updateSlotStatus(item.partSlug, item.slot, { status: 'uploaded', progress: 100 });
      }

      // 4. Confirm newly uploaded blobs in D1 ledger
      if (newlyUploadedHashes.size > 0) {
        setPipelineStage('Confirming uploaded blobs in D1 ledger...');
        await api.confirmBlobs(Array.from(newlyUploadedHashes));
      }

      // 5. Commit atomic multi-part snapshot vN
      setPipelineStage(`Committing atomic snapshot v${nextVersionNumber}...`);
      const shaMap = new Map<string, string>();
      for (const item of slotsToProcess) {
        shaMap.set(`${item.partSlug}:${item.slot}`, item.sha256);
      }

      const changes: CommitPartChange[] = stagedParts.map((part) => {
        const cadHash = shaMap.get(`${part.partSlug}:cad`);
        const meshHash = shaMap.get(`${part.partSlug}:mesh`);
        const isSldasm = part.cad ? isSolidWorksAssembly(part.cad.file.name) : false;

        const change: CommitPartChange = {
          partSlug: part.partSlug,
          requiresMesh: isSldasm ? false : part.requiresMesh,
        };

        if (part.cad && cadHash) {
          change.cadHash = cadHash;
          change.cadFilename = part.cad.file.name;
        }
        if (part.mesh && meshHash) {
          change.meshHash = meshHash;
          change.meshFilename = part.mesh.file.name;
        }

        return change;
      });

      const res = await api.commitSnapshot(projectId, {
        message: trimmedMessage,
        changes,
      });

      toast.success(
        `Committed v${res.commit.versionNumber} (${res.commit.updatedPartCount} updated, ${res.commit.totalManifestParts} total in manifest)`,
      );

      resetAll();
      onOpenChange(false);
      await onCommitted();
    } catch (err) {
      const msg =
        err instanceof ApiError || err instanceof Error
          ? err.message
          : 'Commit pipeline failed.';
      setSubmitError(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
      setPipelineStage(null);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (submitting) return;
        onOpenChange(next);
        if (!next) resetAll();
      }}
    >
      <DialogContent className="max-h-[90vh] max-w-3xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span>Stage &amp; Commit Revision</span>
            <Badge variant="outline" className="font-mono text-emerald-400 border-emerald-500/30">
              {projectSlug} → v{nextVersionNumber}
            </Badge>
          </DialogTitle>
          <DialogDescription>
            Drop CAD (<span className="font-mono text-zinc-300">.sldprt, .sldasm, .step</span>) and
            Mesh (<span className="font-mono text-zinc-300">.stl, .3mf</span>) files. Files are
            auto-paired by canonical part slug, hashed in your browser, and streamed directly to R2.
          </DialogDescription>
        </DialogHeader>

        {!r2Configured && (
          <div className="flex items-start gap-2.5 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-300">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
            <div>
              <p className="font-medium">R2 Presigned Upload Not Configured</p>
              <p className="mt-0.5 text-amber-300/80">
                Deduplicated hashes that already exist can still commit, but uploading new binary
                blobs requires R2 credentials on the Worker.
              </p>
            </div>
          </div>
        )}

        <form onSubmit={handleCommit} className="space-y-4">
          {/* Bulk Drag-and-Drop Zone */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (!submitting) setIsDragging(true);
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              setIsDragging(false);
            }}
            onDrop={(e) => {
              e.preventDefault();
              setIsDragging(false);
              if (!submitting && e.dataTransfer.files.length > 0) {
                ingestFiles(e.dataTransfer.files);
              }
            }}
            className={cn(
              'flex flex-col items-center justify-center rounded-lg border border-dashed px-4 py-7 text-center transition-colors',
              isDragging
                ? 'border-emerald-400 bg-emerald-500/10'
                : 'border-zinc-700/80 bg-zinc-900/40 hover:border-zinc-600',
            )}
          >
            <FolderUp className="mb-2.5 h-7 w-7 text-emerald-400" />
            <p className="text-sm font-medium text-zinc-200">
              Drag &amp; drop CAD + Mesh files here
            </p>
            <p className="mt-1 text-xs text-zinc-400">
              Canonical filenames are preserved verbatim. SolidWorks <code className="font-mono">~$*</code>{' '}
              temp lock files are automatically ignored.
            </p>
            <input
              ref={bulkInputRef}
              type="file"
              multiple
              accept={ACCEPT_ALL}
              className="hidden"
              onChange={(e) => {
                if (e.target.files) {
                  ingestFiles(e.target.files);
                  e.target.value = '';
                }
              }}
            />
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="mt-3"
              disabled={submitting}
              onClick={() => bulkInputRef.current?.click()}
            >
              <Upload className="h-3.5 w-3.5" />
              Browse Files
            </Button>
          </div>

          {ignoredTempFiles.length > 0 && (
            <div className="flex items-start gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-300">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
              <div>
                <span className="font-medium">Ignored SolidWorks temp lock files: </span>
                <span className="font-mono">{ignoredTempFiles.join(', ')}</span>
              </div>
            </div>
          )}

          {ignoredOtherFiles.length > 0 && (
            <div className="flex items-start gap-2 rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs text-zinc-300">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-zinc-400" />
              <div>
                <span className="font-medium">Skipped unsupported files: </span>
                <span className="font-mono">{ignoredOtherFiles.join(', ')}</span>
              </div>
            </div>
          )}

          {/* Staged Logical Parts List */}
          {stagedParts.length > 0 && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between">
                <Label className="text-xs uppercase tracking-wider text-zinc-400">
                  Staged Parts ({stagedParts.length})
                </Label>
                {!submitting && (
                  <button
                    type="button"
                    onClick={() => setStagedParts([])}
                    className="text-xs text-zinc-500 hover:text-zinc-300 cursor-pointer"
                  >
                    Clear all
                  </button>
                )}
              </div>

              <div className="space-y-2.5">
                {stagedParts.map((part) => {
                  const existing = existingBySlug.get(part.partSlug);
                  const isSldasm = part.cad ? isSolidWorksAssembly(part.cad.file.name) : false;
                  const lockedByOther =
                    existing?.lock && existing.lock.lockedById !== currentUserId
                      ? existing.lock
                      : null;
                  const lockedByMe =
                    existing?.lock && existing.lock.lockedById === currentUserId
                      ? existing.lock
                      : null;

                  return (
                    <div
                      key={part.partSlug}
                      className="rounded-lg border border-zinc-800 bg-zinc-900/60 p-3 space-y-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-sm font-semibold text-zinc-100">
                            {part.partSlug}
                          </span>
                          {existing ? (
                            <Badge variant="outline" className="text-[11px]">
                              Updating existing part
                            </Badge>
                          ) : (
                            <Badge variant="synced" className="text-[11px]">
                              New part
                            </Badge>
                          )}
                          {isSldasm && (
                            <Badge variant="outline" className="font-mono text-[11px] text-sky-300 border-sky-500/30">
                              .sldasm Assembly
                            </Badge>
                          )}
                          {lockedByMe && (
                            <Badge variant="synced" className="text-[11px]">
                              <Lock className="h-3 w-3" />
                              Your lock (will release on commit)
                            </Badge>
                          )}
                          {lockedByOther && (
                            <Badge variant="destructive" className="text-[11px]">
                              <Lock className="h-3 w-3" />
                              Locked by {lockedByOther.lockedByName}
                            </Badge>
                          )}
                        </div>

                        <div className="flex items-center gap-3">
                          <Tooltip>
                            <TooltipTrigger asChild>
                              <div className="flex items-center gap-2">
                                <span className="text-xs text-zinc-400">Requires Mesh</span>
                                <Switch
                                  checked={isSldasm ? false : part.requiresMesh}
                                  disabled={submitting || isSldasm}
                                  onCheckedChange={(checked) =>
                                    toggleStagedRequiresMesh(part.partSlug, checked)
                                  }
                                />
                              </div>
                            </TooltipTrigger>
                            <TooltipContent>
                              {isSldasm
                                ? 'SolidWorks assemblies (.sldasm) automatically set requires_mesh = false.'
                                : 'Disable for non-printable reference CAD (e.g. off-the-shelf motors).'}
                            </TooltipContent>
                          </Tooltip>

                          <Button
                            type="button"
                            size="icon"
                            variant="ghost"
                            disabled={submitting}
                            onClick={() => removePart(part.partSlug)}
                            aria-label={`Remove ${part.partSlug}`}
                          >
                            <Trash2 className="h-4 w-4 text-zinc-400 hover:text-red-400" />
                          </Button>
                        </div>
                      </div>

                      <div className="grid gap-2.5 sm:grid-cols-2">
                        <SlotBox
                          label="CAD Slot"
                          icon={<FileCode2 className="h-3.5 w-3.5 text-zinc-400" />}
                          accept={ACCEPT_CAD}
                          slot={part.cad}
                          existingFilename={existing?.cadFilename ?? null}
                          disabled={submitting}
                          emptyHint="No CAD staged (pick .sldprt/.sldasm/.step)"
                          onPickFile={(file) =>
                            ingestFiles([file], { partSlug: part.partSlug, slot: 'cad' })
                          }
                          onClear={() => removeSlot(part.partSlug, 'cad')}
                        />

                        <SlotBox
                          label="Mesh Slot"
                          icon={<FileBox className="h-3.5 w-3.5 text-zinc-400" />}
                          accept={ACCEPT_MESH}
                          slot={part.mesh}
                          existingFilename={existing?.meshFilename ?? null}
                          disabled={submitting}
                          emptyHint={
                            isSldasm || !part.requiresMesh
                              ? 'Excluded from Print Pack (requires_mesh = false)'
                              : 'No Mesh staged (pick .stl/.3mf)'
                          }
                          onPickFile={(file) =>
                            ingestFiles([file], { partSlug: part.partSlug, slot: 'mesh' })
                          }
                          onClear={() => removeSlot(part.partSlug, 'mesh')}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Commit Message */}
          <div className="space-y-1.5">
            <Label htmlFor="commit-message">Revision Commit Message</Label>
            <Input
              id="commit-message"
              placeholder="Widened chassis mounting holes and re-exported printable STL"
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              disabled={submitting}
              maxLength={500}
              required
            />
          </div>

          {pipelineStage && (
            <div className="flex items-center gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-300">
              <span className="h-2 w-2 animate-pulse rounded-full bg-emerald-400" />
              <span>{pipelineStage}</span>
            </div>
          )}

          {submitError && (
            <div className="rounded-md border border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-300">
              {submitError}
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={submitting}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={submitting || stagedParts.length === 0 || conflictingLocks.length > 0}
            >
              {submitting
                ? 'Committing Revision...'
                : `Hash, Upload & Commit v${nextVersionNumber}`}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

interface SlotBoxProps {
  label: string;
  icon: React.ReactNode;
  accept: string;
  slot: StagedFileSlot | null;
  existingFilename: string | null;
  emptyHint: string;
  disabled: boolean;
  onPickFile: (file: File) => void;
  onClear: () => void;
}

function SlotBox({
  label,
  icon,
  accept,
  slot,
  existingFilename,
  emptyHint,
  disabled,
  onPickFile,
  onClear,
}: SlotBoxProps): React.JSX.Element {
  const inputRef = useRef<HTMLInputElement | null>(null);

  return (
    <div className="rounded-md border border-zinc-800/90 bg-zinc-950/70 p-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 font-medium text-zinc-300">
          {icon}
          <span>{label}</span>
        </div>

        <input
          ref={inputRef}
          type="file"
          accept={accept}
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) {
              onPickFile(file);
              e.target.value = '';
            }
          }}
        />

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={disabled}
            onClick={() => inputRef.current?.click()}
            className="rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300 hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
          >
            {slot ? 'Replace' : 'Pick file'}
          </button>
          {slot && (
            <button
              type="button"
              disabled={disabled}
              onClick={onClear}
              className="rounded px-1.5 py-0.5 text-[11px] text-zinc-500 hover:text-red-400 disabled:opacity-50 cursor-pointer"
            >
              Clear
            </button>
          )}
        </div>
      </div>

      {!slot ? (
        <div className="mt-2 space-y-0.5 text-[11px] text-zinc-500">
          <p>{emptyHint}</p>
          {existingFilename && (
            <p className="font-mono text-zinc-400">
              Carries forward: {existingFilename}
            </p>
          )}
        </div>
      ) : (
        <div className="mt-2 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="truncate font-mono text-zinc-100" title={slot.file.name}>
              {slot.file.name}
            </span>
            <span className="shrink-0 font-mono text-[11px] text-zinc-500">
              {formatBytes(slot.file.size)}
            </span>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-1.5">
            {slot.sha256 ? (
              <span className="font-mono text-[11px] text-zinc-400">
                sha256:{shortHash(slot.sha256)}
              </span>
            ) : (
              <span className="text-[11px] text-zinc-500">Ready to hash</span>
            )}

            {slot.status === 'hashing' && (
              <Badge variant="outline" className="text-[10px]">
                Hashing...
              </Badge>
            )}
            {slot.status === 'deduplicated' && (
              <Badge variant="synced" className="text-[10px]">
                <Sparkles className="h-2.5 w-2.5" />
                Deduplicated — 0 B transfer
              </Badge>
            )}
            {slot.status === 'uploading' && (
              <Badge variant="meshOnly" className="font-mono text-[10px]">
                Uploading {slot.progress}%
              </Badge>
            )}
            {slot.status === 'uploaded' && (
              <Badge variant="synced" className="text-[10px]">
                <CheckCircle2 className="h-2.5 w-2.5" />
                Uploaded to R2
              </Badge>
            )}
          </div>

          {slot.status === 'uploading' && (
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
              <div
                className="h-full bg-sky-400 transition-all duration-150"
                style={{ width: `${slot.progress}%` }}
              />
            </div>
          )}
        </div>
      )}
    </div>
  );
}

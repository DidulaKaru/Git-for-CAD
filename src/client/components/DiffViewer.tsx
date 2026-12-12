import { OrbitControls } from '@react-three/drei';
import { Canvas, useThree } from '@react-three/fiber';
import type {
  MeshDiffUrlsResponse,
  PartRevisionEntry,
  PartRevisionsResponse,
  PartState,
} from '@shared/schemas';
import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  Cpu,
  Eye,
  GitCompareArrows,
  Grid3x3,
  Layers,
  Loader2,
  Printer,
  RotateCcw,
  Ruler,
  Shapes,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import type * as React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';
import { acceleratedRaycast } from 'three-mesh-bvh';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { api, ApiError, type PartDetail } from '@/lib/api';
import type {
  DiffPipelineStage,
  DiffSceneResources,
  DiffViewMode,
  MeshDiffStats,
} from '@/lib/diff-types';
import {
  buildDiffSceneResources,
  disposeDiffSceneResources,
  recolorDiffSceneTarget,
  runMeshDiffInWorker,
} from '@/lib/diff-worker-client';
import { cn, formatBytes, shortHash } from '@/lib/utils';

export interface DiffViewerProps {
  projectId: string;
  activeSnapshotId?: string;
  part: PartDetail;
  onClose: () => void;
}

interface OrbitControlsHandle {
  target: THREE.Vector3;
  update: () => void;
}

const TOLERANCE_OPTIONS_MM = [0.02, 0.05, 0.1, 0.25, 0.5] as const;
const DEFAULT_TOLERANCE_MM = 0.05;

const VIEW_MODE_OPTIONS: ReadonlyArray<{
  mode: DiffViewMode;
  label: string;
  description: string;
}> = [
  {
    mode: 'combined',
    label: 'Combined',
    description: 'Target vB signed-distance heatmap + translucent red ghost of removed vA material',
  },
  {
    mode: 'target-only',
    label: 'Target vB',
    description: 'Show only Target vB mesh colored by signed surface deviation',
  },
  {
    mode: 'removed-only',
    label: 'Removed vA',
    description: 'Isolate removed Baseline vA ghost triangles exceeding tolerance',
  },
];

function isAbortError(err: unknown): boolean {
  if (!err) return false;
  if (typeof DOMException !== 'undefined' && err instanceof DOMException) {
    return err.name === 'AbortError';
  }
  if (err instanceof Error) {
    return (
      err.name === 'AbortError' ||
      err.message.toLowerCase().includes('aborted') ||
      err.message.toLowerCase().includes('cancelled')
    );
  }
  return false;
}

function formatDeviationMm(value: number): string {
  if (!Number.isFinite(value) || Math.abs(value) < 1e-6) return '0.000';
  if (Math.abs(value) < 10) return value.toFixed(3);
  return value.toFixed(2);
}

function formatSignedDeltaMm(value: number): string {
  if (!Number.isFinite(value) || Math.abs(value) < 1e-4) return '0.00';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}`;
}

function formatStageLabel(stage: DiffPipelineStage): string {
  switch (stage) {
    case 'fetching':
      return 'Fetching R2 blobs...';
    case 'parsing':
      return 'Parsing STL / 3MF mesh binaries...';
    case 'welding':
      return 'Welding triangle soup (mergeVertices)...';
    case 'building-bvh':
      return 'Building MeshBVH trees...';
    case 'querying-distances':
      return 'Running bidirectional signed-distance queries...';
    case 'complete':
      return 'Uploading heatmap buffers to WebGL...';
  }
}

function computeBuildPlateGridConfig(maxDimensionMm: number): {
  size: number;
  divisions: number;
} {
  if (!Number.isFinite(maxDimensionMm) || maxDimensionMm <= 0) {
    return { size: 250, divisions: 25 };
  }
  if (maxDimensionMm < 1) {
    return { size: 2, divisions: 20 };
  }
  if (maxDimensionMm < 10) {
    return { size: 20, divisions: 20 };
  }
  if (maxDimensionMm <= 220) {
    return { size: 250, divisions: 25 };
  }
  const padded = Math.ceil((maxDimensionMm * 1.4) / 100) * 100;
  const step = padded <= 1000 ? 25 : Math.ceil(padded / 40 / 10) * 10;
  return {
    size: padded,
    divisions: Math.max(10, Math.min(60, Math.round(padded / step))),
  };
}

function renderViewerStateBadge(state: PartState): React.JSX.Element {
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

function pickInitialDiffPair(
  revisionsRes: PartRevisionsResponse,
  meshRevisionsDesc: PartRevisionEntry[],
  activeSnapshotId?: string,
): { baseSnapshotId: string; targetSnapshotId: string } | null {
  if (meshRevisionsDesc.length < 2) {
    return null;
  }

  const activeRev = activeSnapshotId
    ? meshRevisionsDesc.find((rev) => rev.snapshotId === activeSnapshotId)
    : undefined;

  if (activeRev) {
    const earlierDistinct = meshRevisionsDesc.find(
      (rev) =>
        rev.versionNumber < activeRev.versionNumber &&
        rev.meshHash !== null &&
        rev.meshHash !== activeRev.meshHash,
    );
    if (earlierDistinct) {
      return {
        baseSnapshotId: earlierDistinct.snapshotId,
        targetSnapshotId: activeRev.snapshotId,
      };
    }
  }

  const rec = revisionsRes.recommendedDiffPair;
  if (
    rec &&
    meshRevisionsDesc.some((rev) => rev.snapshotId === rec.baseSnapshotId) &&
    meshRevisionsDesc.some((rev) => rev.snapshotId === rec.targetSnapshotId)
  ) {
    return {
      baseSnapshotId: rec.baseSnapshotId,
      targetSnapshotId: rec.targetSnapshotId,
    };
  }

  if (activeRev) {
    const earlierAny = meshRevisionsDesc.find(
      (rev) => rev.versionNumber < activeRev.versionNumber,
    );
    if (earlierAny) {
      return {
        baseSnapshotId: earlierAny.snapshotId,
        targetSnapshotId: activeRev.snapshotId,
      };
    }
  }

  return {
    baseSnapshotId: meshRevisionsDesc[1].snapshotId,
    targetSnapshotId: meshRevisionsDesc[0].snapshotId,
  };
}

interface DiffSceneProps {
  resources: DiffSceneResources | null;
  targetMaterial: THREE.MeshStandardMaterial;
  removedGhostMaterial: THREE.MeshStandardMaterial;
  viewMode: DiffViewMode;
  wireframe: boolean;
  showGrid: boolean;
  resetSignal: number;
  recolorSignal: number;
}

/**
 * Demand-framed Three.js geometric diff scene.
 * Rule 3 Invariant: ZERO continuous `useFrame` loops. Calls `invalidate()`
 * strictly on camera orbit changes, diff load/auto-fit, in-place tolerance recolor,
 * and view/wireframe/grid toggle updates.
 */
function DiffScene({
  resources,
  targetMaterial,
  removedGhostMaterial,
  viewMode,
  wireframe,
  showGrid,
  resetSignal,
  recolorSignal,
}: DiffSceneProps): React.JSX.Element {
  const { camera, controls, invalidate } = useThree();
  const stats = resources && !resources.disposed ? resources.stats : null;

  const gridConfig = useMemo(
    () => computeBuildPlateGridConfig(stats?.maxDimensionMm ?? 250),
    [stats?.maxDimensionMm],
  );

  const buildPlateGrid = useMemo(() => {
    const grid = new THREE.GridHelper(
      gridConfig.size,
      gridConfig.divisions,
      0x10b981,
      0x27272a,
    );
    grid.position.set(0, 0, 0);
    return grid;
  }, [gridConfig.divisions, gridConfig.size]);

  // Rule 3: Explicitly dispose GridHelper geometry & material whenever recreated or unmounted
  useEffect(() => {
    return () => {
      buildPlateGrid.geometry.dispose();
      const mat = buildPlateGrid.material;
      if (Array.isArray(mat)) {
        for (const m of mat) m.dispose();
      } else {
        mat.dispose();
      }
    };
  }, [buildPlateGrid]);

  // Sync wireframe state on component-owned materials and render a single frame
  useEffect(() => {
    targetMaterial.wireframe = wireframe;
    targetMaterial.needsUpdate = true;
    removedGhostMaterial.wireframe = wireframe;
    removedGhostMaterial.needsUpdate = true;
    invalidate();
  }, [invalidate, removedGhostMaterial, targetMaterial, wireframe]);

  // Trigger single-frame render on view mode, build-plate grid toggle, or in-place tolerance recolor
  useEffect(() => {
    invalidate();
  }, [buildPlateGrid, invalidate, recolorSignal, showGrid, viewMode]);

  // Auto-fit camera distance & frustum planes whenever a diff finishes loading or user clicks Reset Camera
  useEffect(() => {
    if (!resources || resources.disposed) {
      invalidate();
      return;
    }

    const diffStats = resources.stats;
    const span = Math.max(diffStats.maxDimensionMm, 1e-3);
    const halfHeight = Math.max(
      0,
      diffStats.overallCenterMm.y - diffStats.overallMinMm.y,
    );
    const distance = span * 2.05;

    const persp = camera as THREE.PerspectiveCamera;
    if ('isPerspectiveCamera' in persp && persp.isPerspectiveCamera) {
      persp.near = Math.max(span * 0.001, 1e-5);
      persp.far = Math.max(span * 80, gridConfig.size * 10, 2000);
      persp.position.set(
        distance * 0.78,
        halfHeight + distance * 0.62,
        distance * 0.78,
      );
      persp.lookAt(0, halfHeight, 0);
      persp.updateProjectionMatrix();
    }

    const orbit = controls as unknown as OrbitControlsHandle | null;
    if (orbit && orbit.target) {
      orbit.target.set(0, halfHeight, 0);
      orbit.update();
    }

    invalidate();
  }, [camera, controls, gridConfig.size, invalidate, resetSignal, resources]);

  // Center combined bounds horizontally at (0, 0) on XZ and rest overallMinMm.y on the Y = 0 build plate
  const meshOffset: [number, number, number] = stats
    ? [-stats.overallCenterMm.x, -stats.overallMinMm.y, -stats.overallCenterMm.z]
    : [0, 0, 0];

  const lightSpan = Math.max(stats?.maxDimensionMm ?? 200, 1);
  const showTargetMesh = viewMode === 'combined' || viewMode === 'target-only';
  const showRemovedGhostMesh =
    (viewMode === 'combined' || viewMode === 'removed-only') &&
    Boolean(resources && !resources.disposed && resources.removedGhostGeometry);

  return (
    <>
      <color attach="background" args={['#09090b']} />
      <ambientLight intensity={0.68} />
      <hemisphereLight args={['#f4f4f5', '#18181b', 0.55]} />
      <directionalLight
        position={[lightSpan * 1.6, lightSpan * 2.4, lightSpan * 1.4]}
        intensity={1.35}
      />
      <directionalLight
        position={[-lightSpan * 1.4, lightSpan * 1.0, -lightSpan * 1.2]}
        intensity={0.55}
      />

      {showGrid && <primitive object={buildPlateGrid} />}

      {resources && !resources.disposed && (
        <group position={meshOffset}>
          {showTargetMesh && (
            <mesh
              geometry={resources.targetGeometry as unknown as THREE.BufferGeometry}
              material={targetMaterial}
              raycast={acceleratedRaycast}
              renderOrder={0}
            />
          )}

          {showRemovedGhostMesh && resources.removedGhostGeometry && (
            <mesh
              geometry={resources.removedGhostGeometry as unknown as THREE.BufferGeometry}
              material={removedGhostMaterial}
              raycast={acceleratedRaycast}
              renderOrder={1}
            />
          )}
        </group>
      )}

      <OrbitControls
        makeDefault
        enableDamping={false}
        onChange={() => invalidate()}
      />
    </>
  );
}

export function DiffViewer({
  projectId,
  activeSnapshotId,
  part,
  onClose,
}: DiffViewerProps): React.JSX.Element {
  const [revisionsRes, setRevisionsRes] = useState<PartRevisionsResponse | null>(null);
  const [revisionsLoading, setRevisionsLoading] = useState<boolean>(true);
  const [revisionsError, setRevisionsError] = useState<string | null>(null);

  const [baseSnapshotId, setBaseSnapshotId] = useState<string>('');
  const [targetSnapshotId, setTargetSnapshotId] = useState<string>('');

  const [diffUrls, setDiffUrls] = useState<MeshDiffUrlsResponse | null>(null);
  const [sceneResources, setSceneResources] = useState<DiffSceneResources | null>(null);
  const [liveStats, setLiveStats] = useState<MeshDiffStats | null>(null);
  const [pipelineStage, setPipelineStage] = useState<DiffPipelineStage>('fetching');
  const [diffLoading, setDiffLoading] = useState<boolean>(false);
  const [diffError, setDiffError] = useState<string | null>(null);

  const [viewMode, setViewMode] = useState<DiffViewMode>('combined');
  const [toleranceMm, setToleranceMm] = useState<number>(DEFAULT_TOLERANCE_MM);
  const [wireframe, setWireframe] = useState<boolean>(false);
  const [showGrid, setShowGrid] = useState<boolean>(true);
  const [resetSignal, setResetSignal] = useState<number>(0);
  const [recolorSignal, setRecolorSignal] = useState<number>(0);

  const activeSnapshotIdRef = useRef<string | undefined>(activeSnapshotId);
  activeSnapshotIdRef.current = activeSnapshotId;

  const toleranceMmRef = useRef<number>(toleranceMm);
  toleranceMmRef.current = toleranceMm;

  // Component-owned materials (explicitly disposed on unmount per Rule 3)
  const targetMaterial = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.46,
        metalness: 0.14,
        side: THREE.DoubleSide,
      }),
    [],
  );

  const removedGhostMaterial = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        transparent: true,
        opacity: 0.36,
        depthWrite: false,
        roughness: 0.5,
        side: THREE.DoubleSide,
      }),
    [],
  );

  useEffect(() => {
    return () => {
      targetMaterial.dispose();
      removedGhostMaterial.dispose();
    };
  }, [removedGhostMaterial, targetMaterial]);

  const meshRevisions = useMemo<PartRevisionEntry[]>(() => {
    if (!revisionsRes) return [];
    return revisionsRes.revisions
      .filter((rev) => rev.hasMesh)
      .slice()
      .sort((a, b) => b.versionNumber - a.versionNumber);
  }, [revisionsRes]);

  const selectedBaseRevision = useMemo(
    () => meshRevisions.find((rev) => rev.snapshotId === baseSnapshotId) ?? null,
    [baseSnapshotId, meshRevisions],
  );

  const selectedTargetRevision = useMemo(
    () => meshRevisions.find((rev) => rev.snapshotId === targetSnapshotId) ?? null,
    [meshRevisions, targetSnapshotId],
  );

  // 1. Fetch part revision timeline on mount / part switch
  useEffect(() => {
    const controller = new AbortController();

    setRevisionsLoading(true);
    setRevisionsError(null);
    setRevisionsRes(null);
    setBaseSnapshotId('');
    setTargetSnapshotId('');
    setDiffUrls(null);
    setSceneResources(null);
    setLiveStats(null);
    setDiffError(null);
    setDiffLoading(false);

    void (async () => {
      try {
        const res = await api.getPartRevisions(projectId, part.id, controller.signal);
        if (controller.signal.aborted) return;

        const meshCapable = res.revisions
          .filter((rev) => rev.hasMesh)
          .slice()
          .sort((a, b) => b.versionNumber - a.versionNumber);

        setRevisionsRes(res);

        const pair = pickInitialDiffPair(res, meshCapable, activeSnapshotIdRef.current);
        if (pair) {
          setBaseSnapshotId(pair.baseSnapshotId);
          setTargetSnapshotId(pair.targetSnapshotId);
        }
      } catch (err) {
        if (controller.signal.aborted || isAbortError(err)) return;
        const msg =
          err instanceof ApiError || err instanceof Error
            ? err.message
            : 'Failed to load part revision timeline.';
        setRevisionsError(msg);
      } finally {
        if (!controller.signal.aborted) {
          setRevisionsLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [part.id, projectId]);

  // 2. Run zero-proxy R2 presigned fetch + off-main-thread BVH signed-distance diff whenever baseline/target pair changes
  useEffect(() => {
    if (!baseSnapshotId || !targetSnapshotId) {
      setDiffUrls(null);
      setSceneResources(null);
      setLiveStats(null);
      setDiffLoading(false);
      setDiffError(null);
      return;
    }

    const controller = new AbortController();
    let effectResources: DiffSceneResources | null = null;

    setDiffLoading(true);
    setDiffError(null);
    setPipelineStage('fetching');
    setDiffUrls(null);
    setSceneResources(null);
    setLiveStats(null);

    void (async () => {
      try {
        const urls = await api.getPartMeshDiffUrls(
          projectId,
          part.id,
          baseSnapshotId,
          targetSnapshotId,
          controller.signal,
        );
        if (controller.signal.aborted) return;

        setDiffUrls(urls);

        const initialTolerance = toleranceMmRef.current;
        const diffResult = await runMeshDiffInWorker({
          baselineUrl: urls.baseline.downloadUrl,
          baselineFilename: urls.baseline.filename,
          targetUrl: urls.target.downloadUrl,
          targetFilename: urls.target.filename,
          toleranceMm: initialTolerance,
          signal: controller.signal,
          onStage: (stage) => {
            if (!controller.signal.aborted) {
              setPipelineStage(stage);
            }
          },
        });
        if (controller.signal.aborted) return;

        const built = buildDiffSceneResources(diffResult);
        if (controller.signal.aborted) {
          disposeDiffSceneResources(built);
          return;
        }

        let resolvedStats: MeshDiffStats = built.stats;
        const latestTolerance = toleranceMmRef.current;
        if (latestTolerance !== initialTolerance) {
          const recolored = recolorDiffSceneTarget(built, latestTolerance);
          const colorAttr = built.targetGeometry.getAttribute('color');
          if (colorAttr) {
            colorAttr.needsUpdate = true;
          }
          resolvedStats = {
            ...resolvedStats,
            toleranceMm: latestTolerance,
            addedVertexCount: recolored.addedVertexCount,
            recessedTargetVertexCount: recolored.recessedTargetVertexCount,
            unchangedVertexCount: recolored.unchangedVertexCount,
            changedTargetPercent: recolored.changedTargetPercent,
          };
        }

        effectResources = built;
        setSceneResources(built);
        setLiveStats(resolvedStats);
        setPipelineStage('complete');
      } catch (err) {
        if (controller.signal.aborted || isAbortError(err)) return;
        const msg =
          err instanceof ApiError || err instanceof Error
            ? err.message
            : 'Failed to compute 3D geometric mesh diff.';
        setDiffError(msg);
      } finally {
        if (!controller.signal.aborted) {
          setDiffLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
      disposeDiffSceneResources(effectResources);
    };
  }, [baseSnapshotId, part.id, projectId, targetSnapshotId]);

  function handleSwapRevisions(): void {
    if (!baseSnapshotId || !targetSnapshotId) return;
    const prevBase = baseSnapshotId;
    const prevTarget = targetSnapshotId;
    setBaseSnapshotId(prevTarget);
    setTargetSnapshotId(prevBase);
  }

  function handleToleranceChange(nextTol: number): void {
    toleranceMmRef.current = nextTol;
    setToleranceMm(nextTol);

    if (sceneResources && !sceneResources.disposed) {
      const recolored = recolorDiffSceneTarget(sceneResources, nextTol);
      const colorAttr = sceneResources.targetGeometry.getAttribute('color');
      if (colorAttr) {
        colorAttr.needsUpdate = true;
      }
      setLiveStats((prev) =>
        prev
          ? {
              ...prev,
              toleranceMm: nextTol,
              addedVertexCount: recolored.addedVertexCount,
              recessedTargetVertexCount: recolored.recessedTargetVertexCount,
              unchangedVertexCount: recolored.unchangedVertexCount,
              changedTargetPercent: recolored.changedTargetPercent,
            }
          : prev,
      );
      setRecolorSignal((n) => n + 1);
    }
  }

  const insufficientMeshRevisions =
    !revisionsLoading && !revisionsError && meshRevisions.length < 2;
  const displayFilename =
    diffUrls?.target.filename ??
    selectedTargetRevision?.meshFilename ??
    part.meshFilename ??
    `${part.partSlug}.stl`;

  return (
    <section
      aria-label="3D Geometric Mesh Diff Viewer"
      className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 shadow-lg shadow-black/40"
    >
      {/* Top Engineering Header */}
      <div className="flex flex-col gap-3 border-b border-zinc-800/90 bg-zinc-900/75 px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-mono text-sm font-semibold text-zinc-100">
              <GitCompareArrows className="h-4 w-4 text-emerald-400" />
              {displayFilename}
            </span>
            <span className="rounded border border-zinc-800 bg-zinc-950 px-2 py-0.5 font-mono text-[11px] text-zinc-400">
              {part.partSlug}
            </span>
            <Badge
              variant="outline"
              className="border-emerald-500/30 bg-emerald-500/10 font-mono text-[11px] text-emerald-300"
            >
              3D Geometric Diff
            </Badge>
            {renderViewerStateBadge(part.state)}
            {revisionsRes && (
              <span className="font-mono text-[11px] text-zinc-500">
                {meshRevisions.length} mesh{' '}
                {meshRevisions.length === 1 ? 'snapshot' : 'snapshots'} •{' '}
                {revisionsRes.distinctMeshCount} distinct{' '}
                {revisionsRes.distinctMeshCount === 1 ? 'blob' : 'blobs'}
              </span>
            )}
          </div>

          {/* Active Comparison Telemetry Summary */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {liveStats ? (
              <>
                <span className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-950 px-2 py-0.5 font-mono text-[11px] text-zinc-200">
                  <Ruler className="h-3 w-3 text-emerald-400" />
                  &Delta; BBox: {formatSignedDeltaMm(liveStats.boundingBoxDeltaMm.x)},{' '}
                  {formatSignedDeltaMm(liveStats.boundingBoxDeltaMm.y)},{' '}
                  {formatSignedDeltaMm(liveStats.boundingBoxDeltaMm.z)} mm
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-950 px-2 py-0.5 font-mono text-[11px] text-zinc-400">
                  <Shapes className="h-3 w-3 text-zinc-500" />
                  {liveStats.baselineTriangles.toLocaleString()} &rarr;{' '}
                  {liveStats.targetTriangles.toLocaleString()} tris
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-950 px-2 py-0.5 font-mono text-[11px] text-zinc-400">
                  <Cpu className="h-3 w-3 text-sky-400" />
                  Worker {Math.round(liveStats.computeDurationMs)} ms
                </span>
                <span className="font-mono text-[11px] text-zinc-500">
                  MeshBVH signed-distance • demand frameloop
                </span>
              </>
            ) : revisionsLoading ? (
              <span className="font-mono text-[11px] text-zinc-400">
                Loading snapshot revision history for {part.partSlug}...
              </span>
            ) : diffLoading ? (
              <span className="font-mono text-[11px] text-zinc-400">
                {formatStageLabel(pipelineStage)}
              </span>
            ) : (
              <span className="font-mono text-[11px] text-zinc-500">
                Select baseline and target revisions to compare 3D geometry
              </span>
            )}
          </div>
        </div>

        {/* Display & Camera Controls */}
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant={wireframe ? 'secondary' : 'outline'}
            disabled={insufficientMeshRevisions}
            onClick={() => setWireframe((prev) => !prev)}
            aria-pressed={wireframe}
          >
            <Shapes className="h-3.5 w-3.5" />
            Wireframe
          </Button>

          <Button
            type="button"
            size="xs"
            variant={showGrid ? 'secondary' : 'outline'}
            disabled={insufficientMeshRevisions}
            onClick={() => setShowGrid((prev) => !prev)}
            aria-pressed={showGrid}
          >
            <Grid3x3 className="h-3.5 w-3.5" />
            Grid
          </Button>

          <Button
            type="button"
            size="xs"
            variant="outline"
            disabled={!sceneResources || diffLoading || insufficientMeshRevisions}
            onClick={() => setResetSignal((n) => n + 1)}
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reset Camera
          </Button>

          <Button
            type="button"
            size="xs"
            variant="ghost"
            onClick={onClose}
            title="Close 3D Geometric Diff Viewer"
          >
            <X className="h-3.5 w-3.5" />
            Close Diff
          </Button>
        </div>
      </div>

      {/* Revision Selectors, View Mode & In-Place Tolerance Controls */}
      {meshRevisions.length >= 2 && (
        <div className="flex flex-col gap-3 border-b border-zinc-800/80 bg-zinc-900/40 px-4 py-2.5 xl:flex-row xl:items-center xl:justify-between">
          {/* Baseline (vA) ⇄ Target (vB) Snapshot Selectors */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5">
              <label
                htmlFor="diff-baseline-select"
                className="font-mono text-[11px] font-medium uppercase tracking-wider text-red-300/90"
              >
                Baseline (vA)
              </label>
              <select
                id="diff-baseline-select"
                value={baseSnapshotId}
                onChange={(e) => setBaseSnapshotId(e.target.value)}
                className="h-7 max-w-[230px] rounded border border-zinc-800 bg-zinc-950 px-2 font-mono text-xs text-zinc-200 focus-ring"
              >
                {meshRevisions.map((rev) => (
                  <option key={rev.snapshotId} value={rev.snapshotId}>
                    v{rev.versionNumber} ({shortHash(rev.meshHash)})
                    {rev.meshSizeBytes !== null ? ` • ${formatBytes(rev.meshSizeBytes)}` : ''} —{' '}
                    {rev.message.slice(0, 28)}
                  </option>
                ))}
              </select>
            </div>

            <Button
              type="button"
              size="xs"
              variant="outline"
              onClick={handleSwapRevisions}
              disabled={!baseSnapshotId || !targetSnapshotId}
              title="Swap Baseline (vA) and Target (vB) snapshots"
              className="font-mono"
            >
              <ArrowLeftRight className="h-3.5 w-3.5 text-zinc-400" />
              Swap
            </Button>

            <div className="flex items-center gap-1.5">
              <label
                htmlFor="diff-target-select"
                className="font-mono text-[11px] font-medium uppercase tracking-wider text-emerald-300/90"
              >
                Target (vB)
              </label>
              <select
                id="diff-target-select"
                value={targetSnapshotId}
                onChange={(e) => setTargetSnapshotId(e.target.value)}
                className="h-7 max-w-[230px] rounded border border-zinc-800 bg-zinc-950 px-2 font-mono text-xs text-zinc-200 focus-ring"
              >
                {meshRevisions.map((rev) => (
                  <option key={rev.snapshotId} value={rev.snapshotId}>
                    v{rev.versionNumber} ({shortHash(rev.meshHash)})
                    {rev.meshSizeBytes !== null ? ` • ${formatBytes(rev.meshSizeBytes)}` : ''} —{' '}
                    {rev.message.slice(0, 28)}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* View Mode & Tolerance (mm) Instant Recolor Controls */}
          <div className="flex flex-wrap items-center gap-3">
            <div
              role="group"
              aria-label="Diff View Mode"
              className="inline-flex items-center rounded-md border border-zinc-800 bg-zinc-950 p-0.5"
            >
              <span className="inline-flex items-center gap-1 px-2 font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                <Eye className="h-3 w-3" />
                View
              </span>
              {VIEW_MODE_OPTIONS.map((opt) => {
                const active = viewMode === opt.mode;
                return (
                  <button
                    key={opt.mode}
                    type="button"
                    onClick={() => setViewMode(opt.mode)}
                    title={opt.description}
                    aria-pressed={active}
                    className={cn(
                      'rounded px-2 py-1 font-mono text-[11px] transition-colors cursor-pointer',
                      active
                        ? 'bg-zinc-800 font-semibold text-zinc-100 shadow-sm'
                        : 'text-zinc-400 hover:text-zinc-200',
                    )}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <div
              role="group"
              aria-label="Deviation Tolerance in Millimeters"
              className="inline-flex items-center rounded-md border border-zinc-800 bg-zinc-950 p-0.5"
            >
              <span className="inline-flex items-center gap-1 px-2 font-mono text-[10px] uppercase tracking-wider text-zinc-500">
                <SlidersHorizontal className="h-3 w-3" />
                Tol
              </span>
              {TOLERANCE_OPTIONS_MM.map((tol) => {
                const active = Math.abs(toleranceMm - tol) < 1e-6;
                return (
                  <button
                    key={tol}
                    type="button"
                    onClick={() => handleToleranceChange(tol)}
                    title={`Recolor target heatmap with ±${tol.toFixed(2)} mm deadband tolerance`}
                    aria-pressed={active}
                    className={cn(
                      'rounded px-2 py-1 font-mono text-[11px] transition-colors cursor-pointer',
                      active
                        ? 'bg-emerald-500/20 font-semibold text-emerald-300 border border-emerald-500/30'
                        : 'text-zinc-400 hover:text-zinc-200',
                    )}
                  >
                    {tol.toFixed(2)}
                  </button>
                );
              })}
              <span className="px-1.5 font-mono text-[10px] text-zinc-500">mm</span>
            </div>
          </div>
        </div>
      )}

      {/* Prominent Bit-Identical SHA-256 Match Banner */}
      {diffUrls?.identicalHashes && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-500/30 bg-emerald-500/15 px-4 py-2 text-xs text-emerald-200"
        >
          <div className="flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            <span className="font-semibold">
              Bit-Identical Mesh Geometry (<code className="font-mono">SHA-256</code> match &mdash;{' '}
              <code className="font-mono">0.000 mm</code> deviation)
            </span>
          </div>
          <span className="font-mono text-[11px] text-emerald-300/90">
            v{diffUrls.baseline.versionNumber} &amp; v{diffUrls.target.versionNumber} share blob{' '}
            {shortHash(diffUrls.target.sha256)}
          </span>
        </div>
      )}

      {/* Color Legend & Quantitative Deviation Metrics Strip */}
      {liveStats && (
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-800/80 bg-zinc-950/90 px-4 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-4">
            {/* Emerald: Added Material */}
            <div className="inline-flex items-center gap-2">
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 rounded-full bg-emerald-400 shadow-sm shadow-emerald-400/50"
              />
              <span className="font-mono text-[11px] text-zinc-200">
                <strong className="text-emerald-300">
                  Added (+{formatDeviationMm(liveStats.maxAddedMm)} mm)
                </strong>{' '}
                <span className="text-zinc-500">•</span>{' '}
                <span className="text-zinc-400">
                  {liveStats.addedVertexCount.toLocaleString()} verts
                </span>
              </span>
            </div>

            {/* Red: Removed Material */}
            <div className="inline-flex items-center gap-2">
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 rounded-full bg-red-400 shadow-sm shadow-red-400/50"
              />
              <span className="font-mono text-[11px] text-zinc-200">
                <strong className="text-red-300">
                  Removed (-{formatDeviationMm(liveStats.maxRemovedMm)} mm)
                </strong>{' '}
                <span className="text-zinc-500">•</span>{' '}
                <span className="text-zinc-400">
                  {liveStats.removedOverlayTriangles.toLocaleString()} ghost tris
                </span>
              </span>
            </div>

            {/* Zinc: Unchanged within Tolerance */}
            <div className="inline-flex items-center gap-2">
              <span
                aria-hidden="true"
                className="h-2.5 w-2.5 rounded-full bg-zinc-400"
              />
              <span className="font-mono text-[11px] text-zinc-200">
                <strong className="text-zinc-300">
                  Unchanged (&plusmn;{toleranceMm.toFixed(2)} mm)
                </strong>{' '}
                <span className="text-zinc-500">•</span>{' '}
                <span className="text-zinc-300">
                  {liveStats.changedTargetPercent.toFixed(1)}% Changed Surface
                </span>
              </span>
            </div>
          </div>

          {selectedBaseRevision && selectedTargetRevision && (
            <span className="font-mono text-[11px] text-zinc-500">
              Comparing v{selectedBaseRevision.versionNumber} &rarr; v
              {selectedTargetRevision.versionNumber}
            </span>
          )}
        </div>
      )}

      {/* Persistent Demand-Framed WebGL Viewport */}
      <div className="relative h-[400px] w-full bg-zinc-950 sm:h-[460px]">
        <Canvas
          frameloop="demand"
          dpr={[1, 2]}
          camera={{ fov: 40, near: 0.1, far: 10000, position: [150, 120, 150] }}
        >
          <DiffScene
            resources={sceneResources}
            targetMaterial={targetMaterial}
            removedGhostMaterial={removedGhostMaterial}
            viewMode={viewMode}
            wireframe={wireframe}
            showGrid={showGrid}
            resetSignal={resetSignal}
            recolorSignal={recolorSignal}
          />
        </Canvas>

        {/* Insufficient Mesh Revisions Informative Panel Overlay */}
        {insufficientMeshRevisions && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-zinc-950 px-6 text-center">
            <div className="flex h-11 w-11 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-400">
              <Layers className="h-5 w-5 text-emerald-400" />
            </div>
            <div className="max-w-md space-y-1.5">
              <h3 className="text-sm font-semibold text-zinc-100">
                At Least Two Mesh Snapshots Required for 3D Diff
              </h3>
              <p className="text-xs leading-relaxed text-zinc-400">
                Logical part{' '}
                <code className="rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 font-mono text-zinc-200">
                  {part.partSlug}
                </code>{' '}
                currently has{' '}
                <span className="font-mono font-semibold text-zinc-200">
                  {meshRevisions.length}
                </span>{' '}
                {meshRevisions.length === 1 ? 'snapshot' : 'snapshots'} containing a committed
                printable mesh (<code className="font-mono">.stl</code> or{' '}
                <code className="font-mono">.3mf</code>). Commit another mesh revision to compare
                added and removed material in 3D.
              </p>
            </div>
          </div>
        )}

        {/* Live Web Worker Stage Indicator Overlay (keeps <Canvas> mounted persistently) */}
        {(revisionsLoading || diffLoading) && !insufficientMeshRevisions && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-zinc-950/75 backdrop-blur-[1px]">
            <Loader2 className="h-6 w-6 animate-spin text-emerald-400" />
            <div className="rounded-lg border border-zinc-800/90 bg-zinc-900/90 px-3.5 py-2 text-center shadow-md">
              <p className="font-mono text-xs font-medium text-zinc-200">
                {revisionsLoading
                  ? `Loading revision timeline for ${part.partSlug}...`
                  : formatStageLabel(pipelineStage)}
              </p>
              {diffLoading && selectedBaseRevision && selectedTargetRevision && (
                <p className="mt-0.5 font-mono text-[11px] text-zinc-400">
                  v{selectedBaseRevision.versionNumber} ({shortHash(selectedBaseRevision.meshHash)})
                  {' '}&rarr;{' '}
                  v{selectedTargetRevision.versionNumber} ({shortHash(selectedTargetRevision.meshHash)})
                </p>
              )}
            </div>
          </div>
        )}

        {/* Error Overlay (preserves mounted <Canvas> context) */}
        {(revisionsError || diffError) && !revisionsLoading && !diffLoading && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-zinc-950/85 px-6 text-center">
            <AlertTriangle className="h-6 w-6 text-red-400" />
            <p className="max-w-md text-xs text-red-300">{revisionsError ?? diffError}</p>
          </div>
        )}

        {/* Removed-Only Empty State Hint when zero triangles were removed */}
        {sceneResources &&
          !diffLoading &&
          !diffError &&
          viewMode === 'removed-only' &&
          !sceneResources.removedGhostGeometry && (
            <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center px-4">
              <div className="rounded-md border border-zinc-800 bg-zinc-900/90 px-3 py-1.5 font-mono text-[11px] text-zinc-300 shadow">
                Zero removed baseline triangles exceed tolerance &mdash; switch to Combined or Target
                vB to view the mesh.
              </div>
            </div>
          )}

        {/* Viewport Orbit Hint Footer */}
        {sceneResources && !revisionsLoading && !diffLoading && !revisionsError && !diffError && (
          <div className="pointer-events-none absolute bottom-2.5 left-3 rounded border border-zinc-800/90 bg-zinc-950/80 px-2.5 py-1 font-mono text-[10px] text-zinc-400">
            Left-drag: Orbit • Right-drag: Pan • Scroll: Zoom
          </div>
        )}
      </div>
    </section>
  );
}

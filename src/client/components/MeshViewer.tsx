import { OrbitControls } from '@react-three/drei';
import { Canvas, useThree } from '@react-three/fiber';
import type { PartState } from '@shared/schemas';
import {
  AlertOctagon,
  AlertTriangle,
  Box,
  CheckCircle2,
  Grid3x3,
  Loader2,
  Printer,
  RotateCcw,
  Ruler,
  Shapes,
  X,
} from 'lucide-react';
import type * as React from 'react';
import { useEffect, useMemo, useState } from 'react';
import * as THREE from 'three';
import { acceleratedRaycast } from 'three-mesh-bvh';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { api, ApiError, type PartDetail } from '@/lib/api';
import {
  detectMeshScaleWarning,
  disposeLoadedMesh,
  fetchAndParseMesh,
  type LoadedMeshAsset,
} from '@/lib/mesh-loader';
import { cn, formatBytes } from '@/lib/utils';

export interface MeshViewerProps {
  projectId: string;
  snapshotId?: string;
  part: PartDetail;
  onClose: () => void;
}

interface OrbitControlsHandle {
  target: THREE.Vector3;
  update: () => void;
}

function formatDimensionMm(value: number): string {
  if (!Number.isFinite(value)) return '0.0';
  if (value > 0 && value < 1) return value.toFixed(3);
  if (value < 10) return value.toFixed(2);
  const twoDec = Number(value.toFixed(2));
  const oneDec = Number(value.toFixed(1));
  return Math.abs(twoDec - oneDec) > 0.004 ? value.toFixed(2) : value.toFixed(1);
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
    // Standard 250 × 250 mm desktop FDM build plate with 10 mm grid squares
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

interface MeshSceneProps {
  asset: LoadedMeshAsset | null;
  fallbackMaterial: THREE.MeshStandardMaterial;
  wireframe: boolean;
  showGrid: boolean;
  resetSignal: number;
}

/**
 * Demand-framed Three.js scene content.
 * Rule 3 Invariant: NEVER uses continuous `useFrame` loops. Calls `invalidate()`
 * strictly on camera orbit changes, mesh load/auto-fit, and display toggle updates.
 */
function MeshScene({
  asset,
  fallbackMaterial,
  wireframe,
  showGrid,
  resetSignal,
}: MeshSceneProps): React.JSX.Element {
  const { camera, controls, invalidate } = useThree();

  const gridConfig = useMemo(
    () => computeBuildPlateGridConfig(asset?.maxDimensionMm ?? 250),
    [asset?.maxDimensionMm],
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

  // Sync wireframe state across component-owned material and any 3MF materials, then invalidate once
  useEffect(() => {
    fallbackMaterial.wireframe = wireframe;
    fallbackMaterial.needsUpdate = true;

    if (asset && !asset.disposed) {
      for (const mat of asset.materials) {
        if ('wireframe' in mat) {
          (mat as THREE.MeshStandardMaterial | THREE.MeshPhongMaterial).wireframe = wireframe;
          mat.needsUpdate = true;
        }
      }
    }

    invalidate();
  }, [asset, fallbackMaterial, invalidate, wireframe]);

  // Re-render single frame when reference build-plate grid visibility toggles
  useEffect(() => {
    invalidate();
  }, [buildPlateGrid, invalidate, showGrid]);

  // Auto-fit camera distance & frustum planes whenever a new mesh finishes loading or user clicks Reset Camera
  useEffect(() => {
    if (!asset || asset.disposed) {
      invalidate();
      return;
    }

    const span = Math.max(asset.maxDimensionMm, 1e-3);
    const halfHeight = asset.boundingBoxMm.y * 0.5;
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
  }, [asset, camera, controls, gridConfig.size, invalidate, resetSignal]);

  // Center mesh horizontally at (0, 0) on XZ and rest its minimum Y face cleanly on the Y = 0 build plate
  const meshOffset: [number, number, number] = asset
    ? [-asset.center.x, -asset.min.y, -asset.center.z]
    : [0, 0, 0];

  const lightSpan = Math.max(asset?.maxDimensionMm ?? 200, 1);

  return (
    <>
      <color attach="background" args={['#09090b']} />
      <ambientLight intensity={0.65} />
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

      {asset && !asset.disposed && (
        <group position={meshOffset}>
          {asset.parts.map((meshPart, idx) => (
            <mesh
              key={`${asset.filename}-${idx}`}
              geometry={meshPart.geometry as unknown as THREE.BufferGeometry}
              material={meshPart.material ?? fallbackMaterial}
              raycast={acceleratedRaycast}
            />
          ))}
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

export function MeshViewer({
  projectId,
  snapshotId,
  part,
  onClose,
}: MeshViewerProps): React.JSX.Element {
  const [asset, setAsset] = useState<LoadedMeshAsset | null>(null);
  const [resolvedFilename, setResolvedFilename] = useState<string>(
    part.meshFilename ?? `${part.partSlug}.stl`,
  );
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const [wireframe, setWireframe] = useState<boolean>(false);
  const [showGrid, setShowGrid] = useState<boolean>(true);
  const [resetSignal, setResetSignal] = useState<number>(0);

  // Component-owned material for unitless STL meshes (explicitly disposed on unmount per Rule 3)
  const fallbackMaterial = useMemo(
    () =>
      new THREE.MeshStandardMaterial({
        color: '#34d399',
        roughness: 0.42,
        metalness: 0.18,
        side: THREE.DoubleSide,
      }),
    [],
  );

  useEffect(() => {
    return () => {
      fallbackMaterial.dispose();
    };
  }, [fallbackMaterial]);

  // Stream & parse mesh from R2 presigned GET URL; explicitly dispose geometries, materials & BVH trees on part switch & unmount
  useEffect(() => {
    let cancelled = false;
    let effectAsset: LoadedMeshAsset | null = null;

    setLoading(true);
    setError(null);
    setAsset(null);
    setResolvedFilename(part.meshFilename ?? `${part.partSlug}.stl`);

    if (!part.meshHash) {
      setLoading(false);
      setError('This part does not have a committed printable mesh in the active snapshot.');
      return () => {
        cancelled = true;
      };
    }

    void (async () => {
      try {
        const downloadInfo = await api.getPartDownloadUrl(
          projectId,
          part.id,
          'mesh',
          snapshotId,
        );
        if (cancelled) return;

        setResolvedFilename(downloadInfo.filename);

        const loaded = await fetchAndParseMesh(
          downloadInfo.downloadUrl,
          downloadInfo.filename,
        );
        if (cancelled) {
          disposeLoadedMesh(loaded);
          return;
        }

        effectAsset = loaded;
        setAsset(loaded);
      } catch (err) {
        if (cancelled) return;
        const msg =
          err instanceof ApiError || err instanceof Error
            ? err.message
            : 'Failed to stream and parse 3D mesh from Cloudflare R2.';
        setError(msg);
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      disposeLoadedMesh(effectAsset);
    };
  }, [part.id, part.meshFilename, part.meshHash, part.partSlug, projectId, snapshotId]);

  const scaleWarning = useMemo(
    () => (asset ? detectMeshScaleWarning(asset.boundingBoxMm) : null),
    [asset],
  );

  return (
    <section
      aria-label="3D Mesh Inspector"
      className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-950 shadow-lg shadow-black/40"
    >
      {/* Engineering HUD Header */}
      <div className="flex flex-col gap-3 border-b border-zinc-800/90 bg-zinc-900/75 px-4 py-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 font-mono text-sm font-semibold text-zinc-100">
              <Box className="h-4 w-4 text-emerald-400" />
              {resolvedFilename}
            </span>
            <span className="rounded border border-zinc-800 bg-zinc-950 px-2 py-0.5 font-mono text-[11px] text-zinc-400">
              {part.partSlug}
            </span>
            {renderViewerStateBadge(part.state)}
            {part.meshVersion !== null && (
              <Badge variant="outline" className="font-mono text-[11px] text-zinc-300">
                Mesh v{part.meshVersion}
              </Badge>
            )}
            {part.meshSizeBytes !== null && (
              <span className="font-mono text-[11px] text-zinc-500">
                {formatBytes(part.meshSizeBytes)}
              </span>
            )}
          </div>

          {/* Bounding Box & Triangle Telemetry */}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            {asset ? (
              <>
                <span
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[11px]',
                    scaleWarning?.severity === 'error'
                      ? 'border-red-500/40 bg-red-500/10 text-red-300'
                      : scaleWarning?.severity === 'warning'
                        ? 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                        : 'border-zinc-800 bg-zinc-950 text-zinc-200',
                  )}
                >
                  <Ruler className="h-3 w-3 text-emerald-400" />
                  {formatDimensionMm(asset.boundingBoxMm.x)} &times;{' '}
                  {formatDimensionMm(asset.boundingBoxMm.y)} &times;{' '}
                  {formatDimensionMm(asset.boundingBoxMm.z)} mm
                </span>
                <span className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-950 px-2 py-0.5 font-mono text-[11px] text-zinc-400">
                  <Shapes className="h-3 w-3 text-zinc-500" />
                  {asset.triangleCount.toLocaleString()} tris
                </span>
                <span className="font-mono text-[11px] text-zinc-500">
                  BVH accelerated • demand frameloop
                </span>
              </>
            ) : loading ? (
              <span className="font-mono text-[11px] text-zinc-400">
                Streaming mesh binary directly from Cloudflare R2...
              </span>
            ) : (
              <span className="font-mono text-[11px] text-zinc-500">No geometry loaded</span>
            )}
          </div>
        </div>

        {/* Display & Camera Controls */}
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="xs"
            variant={wireframe ? 'secondary' : 'outline'}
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
            disabled={!asset || loading}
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
            title="Close 3D Inspector"
          >
            <X className="h-3.5 w-3.5" />
            Close Inspector
          </Button>
        </div>
      </div>

      {/* Prominent Unit / Scaling Heuristic Alert Banner */}
      {scaleWarning && (
        <div
          role="alert"
          className={cn(
            'flex items-start gap-2.5 border-b px-4 py-2.5 text-xs',
            scaleWarning.severity === 'error'
              ? 'border-red-500/40 bg-red-500/15 text-red-200'
              : 'border-amber-500/40 bg-amber-500/15 text-amber-200',
          )}
        >
          {scaleWarning.severity === 'error' ? (
            <AlertOctagon className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
          ) : (
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
          )}
          <div className="space-y-0.5">
            <p className="font-mono text-[11px] font-semibold uppercase tracking-wider">
              Scale Check ({scaleWarning.code})
            </p>
            <p>{scaleWarning.message}</p>
          </div>
        </div>
      )}

      {/* CAD_AHEAD Stale Mesh Notice */}
      {part.state === 'CAD_AHEAD' && (
        <div className="flex items-center gap-2 border-b border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-300">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-400" />
          <span>
            Inspecting Mesh{' '}
            <span className="font-mono font-semibold">
              {part.meshVersion !== null ? `v${part.meshVersion}` : ''}
            </span>{' '}
            while CAD Source is ahead at{' '}
            <span className="font-mono font-semibold">
              {part.cadVersion !== null ? `v${part.cadVersion}` : 'HEAD'}
            </span>{' '}
            — this stale mesh is withheld from Print Pack downloads.
          </span>
        </div>
      )}

      {/* Persistent Demand-Framed WebGL Viewport */}
      <div className="relative h-[380px] w-full bg-zinc-950 sm:h-[430px]">
        <Canvas
          frameloop="demand"
          dpr={[1, 2]}
          camera={{ fov: 40, near: 0.1, far: 10000, position: [150, 120, 150] }}
        >
          <MeshScene
            asset={asset}
            fallbackMaterial={fallbackMaterial}
            wireframe={wireframe}
            showGrid={showGrid}
            resetSignal={resetSignal}
          />
        </Canvas>

        {/* Loading Overlay (keeps <Canvas> mounted so WebGL context is reused across part switches) */}
        {loading && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 bg-zinc-950/70 backdrop-blur-[1px]">
            <Loader2 className="h-6 w-6 animate-spin text-emerald-400" />
            <span className="font-mono text-xs text-zinc-300">
              Loading {resolvedFilename}...
            </span>
          </div>
        )}

        {/* Error Overlay (also preserves mounted <Canvas> context) */}
        {error && !loading && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-zinc-950/85 px-6 text-center">
            <AlertTriangle className="h-6 w-6 text-red-400" />
            <p className="max-w-md text-xs text-red-300">{error}</p>
          </div>
        )}

        {/* Viewport Orbit Hint Footer */}
        {asset && !loading && !error && (
          <div className="pointer-events-none absolute bottom-2.5 left-3 rounded border border-zinc-800/90 bg-zinc-950/80 px-2.5 py-1 font-mono text-[10px] text-zinc-400">
            Left-drag: Orbit • Right-drag: Pan • Scroll: Zoom
          </div>
        )}
      </div>
    </section>
  );
}

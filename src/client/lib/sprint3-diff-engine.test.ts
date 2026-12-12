import type { MeshDiffUrlsResponse, PartRevisionsResponse } from '@shared/schemas';
import { strToU8, zipSync } from 'three/examples/jsm/libs/fflate.module.js';
import { MeshBVH } from 'three-mesh-bvh';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, clearD1Bookmark } from '@/lib/api';
import {
  buildTargetHeatmapColors,
  collectDiffTransferables,
  computeGeometricDiff,
} from '@/lib/diff-engine';
import type {
  DiffPipelineStage,
  DiffWorkerRequest,
  DiffWorkerResponse,
} from '@/lib/diff-types';
import {
  buildDiffSceneResources,
  disposeDiffSceneResources,
  recolorDiffSceneTarget,
  runMeshDiffInWorker,
} from '@/lib/diff-worker-client';

type Vec3Tuple = readonly [number, number, number];

interface TriangleRecord {
  normal: Vec3Tuple;
  a: Vec3Tuple;
  b: Vec3Tuple;
  c: Vec3Tuple;
}

/**
 * Generates the 12 outward-facing triangles of an axis-aligned rectangular prism
 * spanning `[0, sizeX] × [0, sizeY] × [0, sizeZ]`.
 * If `subdivideTopFace` is true, splits the `+Z` top face into a 4-triangle fan around
 * its interior center `(sizeX / 2, sizeY / 2, sizeZ)` (14 triangles, 9 unique vertices),
 * enabling interior recessed surface distance queries when a face is machined inward.
 */
function buildBoxTriangles(
  sizeX: number,
  sizeY: number,
  sizeZ: number,
  options?: { subdivideTopFace?: boolean },
): TriangleRecord[] {
  const v000: Vec3Tuple = [0, 0, 0];
  const v100: Vec3Tuple = [sizeX, 0, 0];
  const v110: Vec3Tuple = [sizeX, sizeY, 0];
  const v010: Vec3Tuple = [0, sizeY, 0];
  const v001: Vec3Tuple = [0, 0, sizeZ];
  const v101: Vec3Tuple = [sizeX, 0, sizeZ];
  const v111: Vec3Tuple = [sizeX, sizeY, sizeZ];
  const v011: Vec3Tuple = [0, sizeY, sizeZ];

  const topTriangles: TriangleRecord[] = options?.subdivideTopFace
    ? (() => {
        const vTopCenter: Vec3Tuple = [sizeX * 0.5, sizeY * 0.5, sizeZ];
        return [
          { normal: [0, 0, 1], a: v001, b: v101, c: vTopCenter },
          { normal: [0, 0, 1], a: v101, b: v111, c: vTopCenter },
          { normal: [0, 0, 1], a: v111, b: v011, c: vTopCenter },
          { normal: [0, 0, 1], a: v011, b: v001, c: vTopCenter },
        ];
      })()
    : [
        { normal: [0, 0, 1], a: v001, b: v101, c: v111 },
        { normal: [0, 0, 1], a: v001, b: v111, c: v011 },
      ];

  return [
    // -Z bottom
    { normal: [0, 0, -1], a: v000, b: v010, c: v110 },
    { normal: [0, 0, -1], a: v000, b: v110, c: v100 },
    // +Z top
    ...topTriangles,
    // -Y front
    { normal: [0, -1, 0], a: v000, b: v100, c: v101 },
    { normal: [0, -1, 0], a: v000, b: v101, c: v001 },
    // +Y back
    { normal: [0, 1, 0], a: v010, b: v011, c: v111 },
    { normal: [0, 1, 0], a: v010, b: v111, c: v110 },
    // -X left
    { normal: [-1, 0, 0], a: v000, b: v001, c: v011 },
    { normal: [-1, 0, 0], a: v000, b: v011, c: v010 },
    // +X right
    { normal: [1, 0, 0], a: v100, b: v110, c: v111 },
    { normal: [1, 0, 0], a: v100, b: v111, c: v101 },
  ];
}

function encodeTrianglesToBinaryStl(triangles: TriangleRecord[]): ArrayBuffer {
  const totalBytes = 84 + triangles.length * 50;
  const buffer = new ArrayBuffer(totalBytes);
  const header = new Uint8Array(buffer, 0, 80);
  header.set(new TextEncoder().encode('Git-for-CAD Sprint 3 Binary STL Diff Fixture'));

  const view = new DataView(buffer);
  view.setUint32(80, triangles.length, true);

  let offset = 84;
  const writeVec3 = (v: Vec3Tuple): void => {
    view.setFloat32(offset, v[0], true);
    view.setFloat32(offset + 4, v[1], true);
    view.setFloat32(offset + 8, v[2], true);
    offset += 12;
  };

  for (const tri of triangles) {
    writeVec3(tri.normal);
    writeVec3(tri.a);
    writeVec3(tri.b);
    writeVec3(tri.c);
    view.setUint16(offset, 0, true);
    offset += 2;
  }

  return buffer;
}

function buildBinaryBoxStlBuffer(
  sizeX: number,
  sizeY: number,
  sizeZ: number,
  options?: { subdivideTopFace?: boolean },
): ArrayBuffer {
  return encodeTrianglesToBinaryStl(buildBoxTriangles(sizeX, sizeY, sizeZ, options));
}

function buildZipped3MfBoxBuffer(sizeX: number, sizeY: number, sizeZ: number): ArrayBuffer {
  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />
  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml" />
</Types>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" />
</Relationships>`;

  const modelXml = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources>
    <object id="1" name="PrecisionBlock" type="model">
      <mesh>
        <vertices>
          <vertex x="0" y="0" z="0" />
          <vertex x="${sizeX}" y="0" z="0" />
          <vertex x="${sizeX}" y="${sizeY}" z="0" />
          <vertex x="0" y="${sizeY}" z="0" />
          <vertex x="0" y="0" z="${sizeZ}" />
          <vertex x="${sizeX}" y="0" z="${sizeZ}" />
          <vertex x="${sizeX}" y="${sizeY}" z="${sizeZ}" />
          <vertex x="0" y="${sizeY}" z="${sizeZ}" />
        </vertices>
        <triangles>
          <triangle v1="0" v2="3" v3="2" />
          <triangle v1="0" v2="2" v3="1" />
          <triangle v1="4" v2="5" v3="6" />
          <triangle v1="4" v2="6" v3="7" />
          <triangle v1="0" v2="1" v3="5" />
          <triangle v1="0" v2="5" v3="4" />
          <triangle v1="3" v2="7" v3="6" />
          <triangle v1="3" v2="6" v3="2" />
          <triangle v1="0" v2="4" v3="7" />
          <triangle v1="0" v2="7" v3="3" />
          <triangle v1="1" v2="2" v3="6" />
          <triangle v1="1" v2="6" v3="5" />
        </triangles>
      </mesh>
    </object>
  </resources>
  <build>
    <item objectid="1" />
  </build>
</model>`;

  const zipped = zipSync({
    '[Content_Types].xml': strToU8(contentTypesXml),
    '_rels/.rels': strToU8(relsXml),
    '3D/3dmodel.model': strToU8(modelXml),
  });

  return zipped.buffer.slice(zipped.byteOffset, zipped.byteOffset + zipped.byteLength);
}

/**
 * High-speed procedural binary `.stl` heightfield generator (`2 * gridN * gridN` triangles).
 * For `gridN = 500`, writes `500,000` triangles (`25,000,084` bytes, `1,500,000` soup vertices
 * that weld down to `501 * 501 = 251,001` indexed vertices) directly into a single `ArrayBuffer`.
 *
 * Geometry:
 * - `100 × 100 × 5 mm` 3D contoured mechanical cover plate:
 *   flat `z = 5.0 mm` plateau inside `x, y in [25, 75]`, tapering smoothly down to `z = 0.0 mm`
 *   along the outer perimeter so the BVH has genuine 3D depth.
 * - Optional center boss dome (`bossHeightMm`, radius `10 mm` centered at `(50, 50)` directly
 *   atop the flat `z = 5.0 mm` plateau so perpendicular signed distance at the apex is exact).
 */
function buildProceduralHeightfieldStlBuffer(
  gridN: number,
  bossHeightMm: number,
): ArrayBuffer {
  const spanMm = 100;
  const stepMm = spanMm / gridN;
  const vertsPerSide = gridN + 1;
  const heights = new Float32Array(vertsPerSide * vertsPerSide);

  const bossRadiusMm = 10;
  const bossRadiusSq = bossRadiusMm * bossRadiusMm;

  for (let iy = 0; iy <= gridN; iy++) {
    const y = iy * stepMm;
    const edgeDistY = Math.min(y, spanMm - y);
    const rowOffset = iy * vertsPerSide;

    for (let ix = 0; ix <= gridN; ix++) {
      const x = ix * stepMm;
      const edgeDistX = Math.min(x, spanMm - x);
      const rampT = Math.min(1, Math.min(edgeDistX, edgeDistY) / 25);
      let z = 5.0 * rampT;

      if (bossHeightMm !== 0) {
        const dx = x - 50;
        const dy = y - 50;
        const rSq = dx * dx + dy * dy;
        if (rSq < bossRadiusSq) {
          const r = Math.sqrt(rSq);
          z += bossHeightMm * (0.5 + 0.5 * Math.cos((Math.PI * r) / bossRadiusMm));
        }
      }

      heights[rowOffset + ix] = z;
    }
  }

  const triangleCount = 2 * gridN * gridN;
  const totalBytes = 84 + triangleCount * 50;
  const buffer = new ArrayBuffer(totalBytes);
  new Uint8Array(buffer, 0, 80).set(
    new TextEncoder().encode('Git-for-CAD 500k Triangle Binary STL Heightfield Benchmark'),
  );

  const view = new DataView(buffer);
  view.setUint32(80, triangleCount, true);

  let offset = 84;
  for (let iy = 0; iy < gridN; iy++) {
    const y0 = iy * stepMm;
    const y1 = (iy + 1) * stepMm;
    const row0 = iy * vertsPerSide;
    const row1 = (iy + 1) * vertsPerSide;

    for (let ix = 0; ix < gridN; ix++) {
      const x0 = ix * stepMm;
      const x1 = (ix + 1) * stepMm;

      const z00 = heights[row0 + ix]!;
      const z10 = heights[row0 + ix + 1]!;
      const z11 = heights[row1 + ix + 1]!;
      const z01 = heights[row1 + ix]!;

      // Triangle 1: (x0, y0, z00) -> (x1, y0, z10) -> (x1, y1, z11) (+Z upward winding)
      view.setFloat32(offset, 0, true);
      view.setFloat32(offset + 4, 0, true);
      view.setFloat32(offset + 8, 1, true);
      view.setFloat32(offset + 12, x0, true);
      view.setFloat32(offset + 16, y0, true);
      view.setFloat32(offset + 20, z00, true);
      view.setFloat32(offset + 24, x1, true);
      view.setFloat32(offset + 28, y0, true);
      view.setFloat32(offset + 32, z10, true);
      view.setFloat32(offset + 36, x1, true);
      view.setFloat32(offset + 40, y1, true);
      view.setFloat32(offset + 44, z11, true);
      view.setUint16(offset + 48, 0, true);
      offset += 50;

      // Triangle 2: (x0, y0, z00) -> (x1, y1, z11) -> (x0, y1, z01) (+Z upward winding)
      view.setFloat32(offset, 0, true);
      view.setFloat32(offset + 4, 0, true);
      view.setFloat32(offset + 8, 1, true);
      view.setFloat32(offset + 12, x0, true);
      view.setFloat32(offset + 16, y0, true);
      view.setFloat32(offset + 20, z00, true);
      view.setFloat32(offset + 24, x1, true);
      view.setFloat32(offset + 28, y1, true);
      view.setFloat32(offset + 32, z11, true);
      view.setFloat32(offset + 36, x0, true);
      view.setFloat32(offset + 40, y1, true);
      view.setFloat32(offset + 44, z01, true);
      view.setUint16(offset + 48, 0, true);
      offset += 50;
    }
  }

  return buffer;
}

describe('Sprint 3 — BVH Geometric Diff Engine, Welding, Heatmaps & Disposal', () => {
  afterEach(() => {
    clearD1Bookmark();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('welds STL triangle soup (36 raw vertices -> 8 indexed vertices) and produces a zero-delta neutral Grey diff on identical meshes', () => {
    const boxStl = buildBinaryBoxStlBuffer(50, 30, 15);
    expect(boxStl.byteLength).toBe(684); // 84 + 12 * 50

    const stages: DiffPipelineStage[] = [];
    const diff = computeGeometricDiff({
      baselineBuffer: boxStl,
      baselineFilename: 'Housing.stl',
      targetBuffer: boxStl.slice(0),
      targetFilename: 'Housing.stl',
      toleranceMm: 0.05,
      onStage: (stage) => stages.push(stage),
    });

    expect(stages).toEqual([
      'parsing',
      'welding',
      'building-bvh',
      'querying-distances',
      'complete',
    ]);

    // Proves mergeVertices welded 12 * 3 = 36 triangle-soup corners down to 8 shared vertices
    expect(diff.stats.baselineTriangles).toBe(12);
    expect(diff.stats.targetTriangles).toBe(12);
    expect(diff.stats.weldedBaselineVertices).toBe(8);
    expect(diff.stats.weldedTargetVertices).toBe(8);

    // Zero geometric deviation across all vertices
    expect(diff.stats.unchangedVertexCount).toBe(8);
    expect(diff.stats.addedVertexCount).toBe(0);
    expect(diff.stats.recessedTargetVertexCount).toBe(0);
    expect(diff.stats.removedBaselineVertexCount).toBe(0);
    expect(diff.stats.removedOverlayTriangles).toBe(0);
    expect(diff.stats.changedTargetPercent).toBe(0);
    expect(diff.stats.maxAddedMm).toBe(0);
    expect(diff.stats.maxRemovedMm).toBe(0);
    expect(diff.stats.meanAbsTargetDeviationMm).toBe(0);
    expect(diff.stats.baselineBoundingBoxMm).toEqual({ x: 50, y: 30, z: 15 });
    expect(diff.stats.targetBoundingBoxMm).toEqual({ x: 50, y: 30, z: 15 });
    expect(diff.stats.boundingBoxDeltaMm).toEqual({ x: 0, y: 0, z: 0 });
    expect(diff.removedIndices.length).toBe(0);
    expect(diff.removedPositions.length).toBe(0);

    // Every target vertex RGB equals neutral CAD Grey (0.52, 0.53, 0.57)
    expect(diff.targetColors.length).toBe(8 * 3);
    for (let i = 0; i < 8; i++) {
      expect(diff.targetSignedDistances[i]).toBe(0);
      expect(diff.targetColors[i * 3]).toBeCloseTo(0.52, 5);
      expect(diff.targetColors[i * 3 + 1]).toBeCloseTo(0.53, 5);
      expect(diff.targetColors[i * 3 + 2]).toBeCloseTo(0.57, 5);
    }
  });

  it('detects Added Material (+d -> Green heatmap) and Removed Material (-d -> Red recessed face + z-fighting-free Red ghost overlay)', () => {
    // --- Case A: Added Material (+6.0 mm taller top face: 40×40×20 -> 40×40×26 mm) ---
    const base20 = buildBinaryBoxStlBuffer(40, 40, 20);
    const target26 = buildBinaryBoxStlBuffer(40, 40, 26);

    const addedDiff = computeGeometricDiff({
      baselineBuffer: base20,
      baselineFilename: 'Block.stl',
      targetBuffer: target26,
      targetFilename: 'Block.stl',
      toleranceMm: 0.05,
    });

    expect(addedDiff.stats.maxAddedMm).toBeCloseTo(6.0, 4);
    expect(addedDiff.stats.maxRemovedMm).toBe(0);
    expect(addedDiff.stats.addedVertexCount).toBe(4);
    expect(addedDiff.stats.unchangedVertexCount).toBe(4);
    expect(addedDiff.stats.removedBaselineVertexCount).toBe(0);
    expect(addedDiff.stats.removedOverlayTriangles).toBe(0);
    expect(addedDiff.stats.boundingBoxDeltaMm).toEqual({ x: 0, y: 0, z: 6 });

    for (let i = 0; i < addedDiff.stats.weldedTargetVertices; i++) {
      const z = addedDiff.targetPositions[i * 3 + 2]!;
      const r = addedDiff.targetColors[i * 3]!;
      const g = addedDiff.targetColors[i * 3 + 1]!;
      const b = addedDiff.targetColors[i * 3 + 2]!;

      if (z > 20) {
        // Raised +Z top corners: +6.0 mm signed distance & high-contrast Green
        expect(addedDiff.targetSignedDistances[i]).toBeCloseTo(6.0, 4);
        expect(g).toBeGreaterThan(0.75);
        expect(g).toBeGreaterThan(r);
      } else {
        // Coincident Z = 0 base corners: 0 mm signed distance & neutral CAD Grey
        expect(addedDiff.targetSignedDistances[i]).toBe(0);
        expect(r).toBeCloseTo(0.52, 5);
        expect(g).toBeCloseTo(0.53, 5);
        expect(b).toBeCloseTo(0.57, 5);
      }
    }

    // --- Case B: Removed Material (-8.0 mm machined top face: 40×40×26 -> 40×40×18 mm) ---
    // Subdivide v2's machined z = 18 top face so its interior vertex (20, 20, 18) sits strictly
    // inside v1's [0, 40] × [0, 40] × [0, 26] volume (8.0 mm beneath v1's z = 26 top plane).
    const base26 = buildBinaryBoxStlBuffer(40, 40, 26);
    const targetMachined18 = buildBinaryBoxStlBuffer(40, 40, 18, { subdivideTopFace: true });

    const removedDiff = computeGeometricDiff({
      baselineBuffer: base26,
      baselineFilename: 'Block.stl',
      targetBuffer: targetMachined18,
      targetFilename: 'Block.stl',
      toleranceMm: 0.05,
    });

    expect(removedDiff.stats.maxRemovedMm).toBeCloseTo(8.0, 4);
    expect(removedDiff.stats.maxAddedMm).toBe(0);
    expect(removedDiff.stats.removedBaselineVertexCount).toBe(4); // 4 vanished z = 26 corners of v1
    expect(removedDiff.stats.boundingBoxDeltaMm).toEqual({ x: 0, y: 0, z: -8 });

    // Z-fighting prevention invariant: v1's 2 coincident Z = 0 bottom triangles MUST be omitted
    // from the removed ghost overlay (only the 10 triangles touching removed z = 26 vertices remain)
    expect(removedDiff.stats.removedOverlayTriangles).toBeGreaterThan(0);
    expect(removedDiff.stats.removedOverlayTriangles).toBeLessThan(12);
    expect(removedDiff.stats.removedOverlayTriangles).toBe(10);

    // Every ghost overlay vertex is colored in the Red ramp
    const ghostVertexCount = removedDiff.removedColors.length / 3;
    expect(ghostVertexCount).toBeGreaterThan(0);
    for (let i = 0; i < ghostVertexCount; i++) {
      const r = removedDiff.removedColors[i * 3]!;
      const g = removedDiff.removedColors[i * 3 + 1]!;
      expect(r).toBeGreaterThan(0.9);
      expect(r).toBeGreaterThan(g);
    }

    // Recessed inward-cut top face center vertex (20, 20, 18) on v2 has negative signed distance (-8.0 mm) and Red target color
    expect(removedDiff.stats.recessedTargetVertexCount).toBe(1);
    let foundRecessedInteriorVertex = false;
    for (let i = 0; i < removedDiff.stats.weldedTargetVertices; i++) {
      const x = removedDiff.targetPositions[i * 3]!;
      const y = removedDiff.targetPositions[i * 3 + 1]!;
      const z = removedDiff.targetPositions[i * 3 + 2]!;
      if (Math.abs(x - 20) < 1e-3 && Math.abs(y - 20) < 1e-3 && Math.abs(z - 18) < 1e-3) {
        foundRecessedInteriorVertex = true;
        expect(removedDiff.targetSignedDistances[i]).toBeCloseTo(-8.0, 4);
        const r = removedDiff.targetColors[i * 3]!;
        const g = removedDiff.targetColors[i * 3 + 1]!;
        expect(r).toBeGreaterThan(0.9);
        expect(r).toBeGreaterThan(g);
      }
    }
    expect(foundRecessedInteriorVertex).toBe(true);
  });

  it('supports zipped .3mf diffs, live tolerance recoloring without BVH recompute, and idempotent GPU/BVH disposal (Rule 3)', () => {
    const v1ThreeMf = buildZipped3MfBoxBuffer(20, 20, 10);
    const v2ThreeMf = buildZipped3MfBoxBuffer(20, 20, 10.18); // +0.18 mm shim on +Z face

    const diffResult = computeGeometricDiff({
      baselineBuffer: v1ThreeMf,
      baselineFilename: 'Shim.3mf',
      targetBuffer: v2ThreeMf,
      targetFilename: 'Shim.3mf',
      toleranceMm: 0.05,
    });

    expect(diffResult.stats.weldedBaselineVertices).toBe(8);
    expect(diffResult.stats.weldedTargetVertices).toBe(8);
    expect(diffResult.stats.addedVertexCount).toBe(4);
    expect(diffResult.stats.unchangedVertexCount).toBe(4);
    expect(diffResult.stats.maxAddedMm).toBeCloseTo(0.18, 3);

    // Build Three.js scene resources and verify MeshBVH acceleration tree is attached
    const resources = buildDiffSceneResources(diffResult);
    expect(resources.disposed).toBe(false);
    expect(resources.targetGeometry.boundsTree).toBeInstanceOf(MeshBVH);
    expect(resources.removedGhostGeometry).toBeNull();

    const initialBoundsTree = resources.targetGeometry.boundsTree;

    // Widening tolerance from 0.05 mm -> 0.25 mm recolors all 8 vertices to Grey in-place without rebuilding BVH
    const recolored = recolorDiffSceneTarget(resources, 0.25);
    expect(resources.targetGeometry.boundsTree).toBe(initialBoundsTree);
    expect(recolored.unchangedVertexCount).toBe(8);
    expect(recolored.addedVertexCount).toBe(0);
    expect(recolored.recessedTargetVertexCount).toBe(0);
    expect(recolored.changedTargetPercent).toBe(0);
    expect(resources.stats.toleranceMm).toBe(0.25);
    expect(resources.stats.unchangedVertexCount).toBe(8);
    expect(resources.stats.addedVertexCount).toBe(0);

    const colorAttr = resources.targetGeometry.getAttribute('color');
    expect(colorAttr).toBeDefined();
    const colorArray = colorAttr!.array as Float32Array;
    for (let i = 0; i < 8; i++) {
      expect(colorArray[i * 3]).toBeCloseTo(0.52, 5);
      expect(colorArray[i * 3 + 1]).toBeCloseTo(0.53, 5);
      expect(colorArray[i * 3 + 2]).toBeCloseTo(0.57, 5);
    }

    // Also verify buildTargetHeatmapColors directly on synthetic positive/negative/NaN distances
    const syntheticHeatmap = buildTargetHeatmapColors(
      new Float32Array([0, 0.02, 1.5, -1.5, Number.NaN]),
      0.05,
      2.0,
    );
    expect(syntheticHeatmap.unchangedVertexCount).toBe(3);
    expect(syntheticHeatmap.addedVertexCount).toBe(1);
    expect(syntheticHeatmap.recessedTargetVertexCount).toBe(1);

    disposeDiffSceneResources(resources);
    expect(resources.disposed).toBe(true);
    expect(resources.targetGeometry.boundsTree).toBeUndefined();

    // Test disposal with BOTH targetGeometry and removedGhostGeometry populated (Rule 3)
    const diffWithGhost = computeGeometricDiff({
      baselineBuffer: buildBinaryBoxStlBuffer(30, 30, 20),
      baselineFilename: 'Cut.stl',
      targetBuffer: buildBinaryBoxStlBuffer(30, 30, 12),
      targetFilename: 'Cut.stl',
      toleranceMm: 0.05,
    });
    const ghostResources = buildDiffSceneResources(diffWithGhost);
    expect(ghostResources.targetGeometry.boundsTree).toBeInstanceOf(MeshBVH);
    expect(ghostResources.removedGhostGeometry).not.toBeNull();
    expect(ghostResources.removedGhostGeometry!.boundsTree).toBeInstanceOf(MeshBVH);

    const targetDisposeSpy = vi.spyOn(ghostResources.targetGeometry, 'dispose');
    const ghostDisposeSpy = vi.spyOn(ghostResources.removedGhostGeometry!, 'dispose');

    disposeDiffSceneResources(ghostResources);

    expect(targetDisposeSpy).toHaveBeenCalledTimes(1);
    expect(ghostDisposeSpy).toHaveBeenCalledTimes(1);
    expect(ghostResources.targetGeometry.boundsTree).toBeUndefined();
    expect(ghostResources.removedGhostGeometry!.boundsTree).toBeUndefined();
    expect(ghostResources.disposed).toBe(true);

    // Second call (plus null/undefined) must be an idempotent no-op
    disposeDiffSceneResources(ghostResources);
    disposeDiffSceneResources(null);
    disposeDiffSceneResources(undefined);
    expect(targetDisposeSpy).toHaveBeenCalledTimes(1);
    expect(ghostDisposeSpy).toHaveBeenCalledTimes(1);
  });

  it('deduplicates Transferable ArrayBuffers, manages Dedicated Web Worker lifecycle/termination, and builds api diff URLs', async () => {
    // 1. collectDiffTransferables returns deduplicated ArrayBuffers matching the 10 typed arrays
    const sampleDiff = computeGeometricDiff({
      baselineBuffer: buildBinaryBoxStlBuffer(25, 25, 20),
      baselineFilename: 'Part.stl',
      targetBuffer: buildBinaryBoxStlBuffer(25, 25, 15),
      targetFilename: 'Part.stl',
      toleranceMm: 0.05,
    });

    const transferables = collectDiffTransferables(sampleDiff);
    expect(transferables).toHaveLength(10);
    expect(transferables.every((buf) => buf instanceof ArrayBuffer)).toBe(true);
    expect(new Set(transferables).size).toBe(10);
    expect(transferables).toContain(sampleDiff.targetPositions.buffer);
    expect(transferables).toContain(sampleDiff.removedPositions.buffer);

    // Verify deduplication when two typed array views share the same underlying ArrayBuffer
    const sharedBuf = new ArrayBuffer(24);
    const aliasedDiff = {
      ...sampleDiff,
      removedPositions: new Float32Array(sharedBuf, 0, 3),
      removedNormals: new Float32Array(sharedBuf, 12, 3),
    };
    expect(collectDiffTransferables(aliasedDiff)).toHaveLength(9);

    // 2. Stub globalThis.Worker to verify parallel R2 fetch, Transferable postMessage, progress stages,
    //    and immediate worker.terminate() on 'result', 'error', and AbortController.abort()
    const baseBuf = buildBinaryBoxStlBuffer(20, 20, 10);
    const targetBuf = buildBinaryBoxStlBuffer(20, 20, 14);
    const baseR2Url =
      'https://demoaccount123.r2.cloudflarestorage.com/git-for-cad-dev/blobs/' + '1'.repeat(64);
    const targetR2Url =
      'https://demoaccount123.r2.cloudflarestorage.com/git-for-cad-dev/blobs/' + '2'.repeat(64);

    type WorkerBehavior = 'result' | 'error' | 'hang';
    let nextWorkerBehavior: WorkerBehavior = 'result';

    class FakeDiffWorker {
      public static instances: FakeDiffWorker[] = [];
      public onmessage: ((event: MessageEvent<DiffWorkerResponse>) => void) | null = null;
      public onerror: ((event: ErrorEvent) => void) | null = null;
      public onmessageerror: (() => void) | null = null;
      public postedRequest: DiffWorkerRequest | null = null;
      public postedTransferList: Transferable[] = [];
      public readonly terminate = vi.fn();

      constructor(_scriptUrl: URL | string, _options?: WorkerOptions) {
        FakeDiffWorker.instances.push(this);
      }

      postMessage(request: DiffWorkerRequest, transfer: Transferable[] = []): void {
        this.postedRequest = request;
        this.postedTransferList = transfer;
        const behavior = nextWorkerBehavior;

        queueMicrotask(() => {
          if (behavior === 'result') {
            this.onmessage?.({
              data: {
                type: 'progress',
                requestId: request.requestId,
                stage: 'parsing',
              },
            } as MessageEvent<DiffWorkerResponse>);
            this.onmessage?.({
              data: {
                type: 'progress',
                requestId: request.requestId,
                stage: 'building-bvh',
              },
            } as MessageEvent<DiffWorkerResponse>);
            const computed = computeGeometricDiff({
              baselineBuffer: request.baselineBuffer,
              baselineFilename: request.baselineFilename,
              targetBuffer: request.targetBuffer,
              targetFilename: request.targetFilename,
              toleranceMm: request.toleranceMm,
            });
            this.onmessage?.({
              data: {
                type: 'result',
                requestId: request.requestId,
                result: computed,
              },
            } as MessageEvent<DiffWorkerResponse>);
          } else if (behavior === 'error') {
            this.onmessage?.({
              data: {
                type: 'error',
                requestId: request.requestId,
                error: 'Corrupt STL facet count in worker.',
              },
            } as MessageEvent<DiffWorkerResponse>);
          }
        });
      }
    }

    vi.stubGlobal('Worker', FakeDiffWorker);

    const makeR2Fetch = () =>
      vi.fn<typeof fetch>(async (input) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url === baseR2Url) {
          return new Response(baseBuf.slice(0), { status: 200, statusText: 'OK' });
        }
        if (url === targetR2Url) {
          return new Response(targetBuf.slice(0), { status: 200, statusText: 'OK' });
        }
        return new Response('Not Found', { status: 404, statusText: 'Not Found' });
      });

    // (a) Successful worker run: parallel R2 fetch, 2 transferred buffers, stages forwarded, worker terminated
    nextWorkerBehavior = 'result';
    const observedStages: DiffPipelineStage[] = [];
    const r2FetchOk = makeR2Fetch();
    const workerResult = await runMeshDiffInWorker({
      baselineUrl: baseR2Url,
      baselineFilename: 'Housing.stl',
      targetUrl: targetR2Url,
      targetFilename: 'Housing.stl',
      toleranceMm: 0.05,
      fetchImpl: r2FetchOk,
      onStage: (s) => observedStages.push(s),
    });

    expect(r2FetchOk).toHaveBeenCalledTimes(2);
    expect(observedStages).toEqual(['fetching', 'parsing', 'building-bvh']);
    expect(workerResult.stats.maxAddedMm).toBeCloseTo(4.0, 4);

    const worker1 = FakeDiffWorker.instances[0]!;
    expect(worker1.postedRequest?.type).toBe('compute-diff');
    expect(worker1.postedTransferList).toHaveLength(2);
    expect(worker1.postedTransferList[0]).toBe(worker1.postedRequest?.baselineBuffer);
    expect(worker1.postedTransferList[1]).toBe(worker1.postedRequest?.targetBuffer);
    expect(worker1.terminate).toHaveBeenCalledTimes(1);

    // (b) Worker error message: rejects cleanly and terminates worker immediately
    nextWorkerBehavior = 'error';
    await expect(
      runMeshDiffInWorker({
        baselineUrl: baseR2Url,
        baselineFilename: 'Housing.stl',
        targetUrl: targetR2Url,
        targetFilename: 'Housing.stl',
        fetchImpl: makeR2Fetch(),
      }),
    ).rejects.toThrow(/Corrupt STL facet count in worker/);
    expect(FakeDiffWorker.instances[1]!.terminate).toHaveBeenCalledTimes(1);

    // (c) AbortController cancellation while worker is running: terminates worker immediately
    nextWorkerBehavior = 'hang';
    const abortController = new AbortController();
    const pendingPromise = runMeshDiffInWorker({
      baselineUrl: baseR2Url,
      baselineFilename: 'Housing.stl',
      targetUrl: targetR2Url,
      targetFilename: 'Housing.stl',
      signal: abortController.signal,
      fetchImpl: makeR2Fetch(),
    });

    // Wait a microtask tick for the 2 mocked R2 fetches to resolve and spawn FakeDiffWorker[2]
    await vi.waitFor(() => {
      expect(FakeDiffWorker.instances).toHaveLength(3);
    });
    abortController.abort();

    await expect(pendingPromise).rejects.toThrow(/aborted/i);
    expect(FakeDiffWorker.instances[2]!.terminate).toHaveBeenCalledTimes(1);

    // 3. Verify api.getPartRevisions and api.getPartMeshDiffUrls URL construction & encoding
    const dummyRevisions: PartRevisionsResponse = {
      projectId: 'proj-1',
      projectSlug: 'mars-rover',
      partId: 'part-housing',
      partSlug: 'housing',
      distinctMeshCount: 2,
      recommendedDiffPair: { baseSnapshotId: 'snap/1', targetSnapshotId: 'snap/2' },
      revisions: [],
    };
    const dummyDiffUrls: MeshDiffUrlsResponse = {
      projectId: 'proj-1',
      projectSlug: 'mars-rover',
      partId: 'part-housing',
      partSlug: 'housing',
      identicalHashes: false,
      baseline: {
        snapshotId: 'snap/1',
        versionNumber: 1,
        message: 'v1',
        createdAt: '2026-01-01T00:00:00.000Z',
        sha256: 'a'.repeat(64),
        filename: 'Housing.stl',
        sizeBytes: 1024,
        meshVersion: 1,
        downloadUrl: baseR2Url,
      },
      target: {
        snapshotId: 'snap/2',
        versionNumber: 2,
        message: 'v2',
        createdAt: '2026-01-02T00:00:00.000Z',
        sha256: 'b'.repeat(64),
        filename: 'Housing.stl',
        sizeBytes: 2048,
        meshVersion: 2,
        downloadUrl: targetR2Url,
      },
    };

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify(dummyRevisions), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(dummyDiffUrls), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    const apiAbort = new AbortController();
    const revRes = await api.getPartRevisions('mars-rover', 'part-housing', apiAbort.signal);
    expect(revRes.partSlug).toBe('housing');
    expect(fetchSpy.mock.calls[0]?.[0]).toBe(
      '/api/projects/mars-rover/parts/part-housing/revisions',
    );
    expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBe(apiAbort.signal);

    const urlRes = await api.getPartMeshDiffUrls(
      'mars-rover',
      'part-housing',
      'snap/1',
      'snap/2',
      apiAbort.signal,
    );
    expect(urlRes.identicalHashes).toBe(false);
    expect(fetchSpy.mock.calls[1]?.[0]).toBe(
      '/api/projects/mars-rover/parts/part-housing/mesh-diff?baseSnapshotId=snap%2F1&targetSnapshotId=snap%2F2',
    );
    expect(fetchSpy.mock.calls[1]?.[1]?.signal).toBe(apiAbort.signal);
  });

  it(
    'meets Sprint 3 Performance Gate: computes accurate signed-distance BVH diff on a 500,000-triangle mesh in < 3 seconds',
    () => {
      // Baseline v1.stl: 250 × 250 grid (125,000 triangles) of the piecewise-planar 100×100×5 mm cover plate
      // Target v2.stl: 500 × 500 grid (500,000 triangles = 25,000,084 bytes, 1,500,000 raw STL vertices)
      // with a localized +4.0 mm smooth boss dome centered at (50, 50)
      const v1Buffer = buildProceduralHeightfieldStlBuffer(250, 0);
      const v2Buffer = buildProceduralHeightfieldStlBuffer(500, 4.0);

      expect(v2Buffer.byteLength).toBe(500_000 * 50 + 84); // 25,000,084 bytes

      const result = computeGeometricDiff({
        baselineBuffer: v1Buffer,
        baselineFilename: 'Cover_Plate.stl',
        targetBuffer: v2Buffer,
        targetFilename: 'Cover_Plate.stl',
        toleranceMm: 0.05,
      });

      // 1. Exact 500,000-triangle target mesh
      expect(result.stats.targetTriangles).toBe(500_000);

      // 2. Welded 1,500,000 raw STL triangle-soup vertices down to 501 * 501 = 251,001 indexed vertices
      expect(result.stats.weldedTargetVertices).toBe(501 * 501);

      // 3. Accurately detects the +4.0 mm localized boss while keeping > 200,000 outer vertices unchanged
      expect(result.stats.maxAddedMm).toBeCloseTo(4.0, 1);
      expect(result.stats.addedVertexCount).toBeGreaterThan(0);
      expect(result.stats.unchangedVertexCount).toBeGreaterThan(200_000);

      // 4. IMPLEMENTATION.md Sprint 3 Gate: < 3,000 ms for a 500k-triangle mesh diff
      expect(result.stats.computeDurationMs).toBeLessThan(3000);
    },
    15_000,
  );
});

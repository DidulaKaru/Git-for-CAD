import type { PrintPackResponse } from '@shared/schemas';
import * as THREE from 'three';
import { strToU8, unzipSync, zipSync } from 'three/examples/jsm/libs/fflate.module.js';
import { MeshBVH } from 'three-mesh-bvh';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, clearD1Bookmark } from '@/lib/api';
import {
  detectMeshScaleWarning,
  disposeLoadedMesh,
  fetchAndParseMesh,
  parseMeshArrayBuffer,
} from '@/lib/mesh-loader';
import { streamPrintPackZip, type PrintPackStreamProgress } from '@/lib/print-pack';

type Vec3Tuple = readonly [number, number, number];

interface BoxTriangle {
  normal: Vec3Tuple;
  a: Vec3Tuple;
  b: Vec3Tuple;
  c: Vec3Tuple;
}

/**
 * Generates the 12 outward-facing triangles of an axis-aligned rectangular prism
 * spanning `[0, sizeX] × [0, sizeY] × [0, sizeZ]`.
 */
function buildBoxTriangles(sizeX: number, sizeY: number, sizeZ: number): BoxTriangle[] {
  const v000: Vec3Tuple = [0, 0, 0];
  const v100: Vec3Tuple = [sizeX, 0, 0];
  const v110: Vec3Tuple = [sizeX, sizeY, 0];
  const v010: Vec3Tuple = [0, sizeY, 0];
  const v001: Vec3Tuple = [0, 0, sizeZ];
  const v101: Vec3Tuple = [sizeX, 0, sizeZ];
  const v111: Vec3Tuple = [sizeX, sizeY, sizeZ];
  const v011: Vec3Tuple = [0, sizeY, sizeZ];

  return [
    // -Z bottom
    { normal: [0, 0, -1], a: v000, b: v010, c: v110 },
    { normal: [0, 0, -1], a: v000, b: v110, c: v100 },
    // +Z top
    { normal: [0, 0, 1], a: v001, b: v101, c: v111 },
    { normal: [0, 0, 1], a: v001, b: v111, c: v011 },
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

function buildAsciiBoxStlBuffer(sizeX: number, sizeY: number, sizeZ: number): ArrayBuffer {
  const triangles = buildBoxTriangles(sizeX, sizeY, sizeZ);
  const lines: string[] = ['solid git_for_cad_prism'];

  for (const tri of triangles) {
    lines.push(`  facet normal ${tri.normal[0]} ${tri.normal[1]} ${tri.normal[2]}`);
    lines.push('    outer loop');
    lines.push(`      vertex ${tri.a[0]} ${tri.a[1]} ${tri.a[2]}`);
    lines.push(`      vertex ${tri.b[0]} ${tri.b[1]} ${tri.b[2]}`);
    lines.push(`      vertex ${tri.c[0]} ${tri.c[1]} ${tri.c[2]}`);
    lines.push('    endloop');
    lines.push('  endfacet');
  }

  lines.push('endsolid git_for_cad_prism');
  const bytes = new TextEncoder().encode(lines.join('\n'));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

/**
 * Constructs a spec-compliant binary STL `ArrayBuffer`:
 * - 80-byte binary header
 * - 4-byte little-endian uint32 triangle count (12)
 * - 12 × 50-byte triangle records (normal float32×3, v1 float32×3, v2 float32×3, v3 float32×3, uint16 attr)
 */
function buildBinaryBoxStlBuffer(sizeX: number, sizeY: number, sizeZ: number): ArrayBuffer {
  const triangles = buildBoxTriangles(sizeX, sizeY, sizeZ);
  const totalBytes = 84 + triangles.length * 50;
  const buffer = new ArrayBuffer(totalBytes);
  const headerBytes = new Uint8Array(buffer, 0, 80);
  headerBytes.set(new TextEncoder().encode('Git-for-CAD Binary STL Rectangular Prism Fixture'));

  const view = new DataView(buffer);
  view.setUint32(80, triangles.length, true);

  let offset = 84;
  const writeVec3 = (vec: Vec3Tuple) => {
    view.setFloat32(offset, vec[0], true);
    view.setFloat32(offset + 4, vec[1], true);
    view.setFloat32(offset + 8, vec[2], true);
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

/**
 * Constructs a real OPC-compliant zipped `.3mf` archive in memory using `fflate`.
 */
function buildZipped3MfPrismBuffer(params: {
  unit: 'millimeter' | 'inch' | 'centimeter' | 'meter';
  sizeX: number;
  sizeY: number;
  sizeZ: number;
  buildTransform?: string;
}): ArrayBuffer {
  const { unit, sizeX, sizeY, sizeZ, buildTransform } = params;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />
  <Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml" />
</Types>`;

  const relsXml = `<?xml version="1.0" encoding="UTF-8"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" />
</Relationships>`;

  const transformAttr = buildTransform ? ` transform="${buildTransform}"` : '';

  const modelXml = `<?xml version="1.0" encoding="UTF-8"?>
<model unit="${unit}" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">
  <resources>
    <basematerials id="1">
      <base name="EmeraldPLA" displaycolor="#34D399" />
    </basematerials>
    <object id="2" name="CoverHousing" type="model" pid="1" pindex="0">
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
    <item objectid="2"${transformAttr} />
  </build>
</model>`;

  const zipped = zipSync({
    '[Content_Types].xml': strToU8(contentTypesXml),
    '_rels/.rels': strToU8(relsXml),
    '3D/3dmodel.model': strToU8(modelXml),
  });

  return zipped.buffer.slice(zipped.byteOffset, zipped.byteOffset + zipped.byteLength);
}

describe('Sprint 2 — 3D Mesh Loader, Bounding Box, Unit/Scale Warnings & Disposal', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('parses both ASCII and binary .stl buffers with exact bounding boxes, normals, and MeshBVH acceleration', () => {
    // 1. Binary STL: 60 × 40 × 15 mm rectangular prism (84-byte header + 12 × 50-byte triangles = 684 bytes)
    const binaryStl = buildBinaryBoxStlBuffer(60, 40, 15);
    expect(binaryStl.byteLength).toBe(684);

    const binaryAsset = parseMeshArrayBuffer(binaryStl, 'Chassis.stl');
    expect(binaryAsset.format).toBe('stl');
    expect(binaryAsset.filename).toBe('Chassis.stl');
    expect(binaryAsset.boundingBoxMm).toEqual({ x: 60, y: 40, z: 15 });
    expect(binaryAsset.min).toEqual({ x: 0, y: 0, z: 0 });
    expect(binaryAsset.max).toEqual({ x: 60, y: 40, z: 15 });
    expect(binaryAsset.center).toEqual({ x: 30, y: 20, z: 7.5 });
    expect(binaryAsset.maxDimensionMm).toBe(60);
    expect(binaryAsset.triangleCount).toBe(12);
    expect(binaryAsset.vertexCount).toBe(36);
    expect(binaryAsset.scaleWarning).toBeNull();
    expect(binaryAsset.geometries).toHaveLength(1);

    const binGeom = binaryAsset.geometries[0]!;
    expect(binGeom.getAttribute('normal')).toBeDefined();
    expect(binGeom.getAttribute('normal')?.count).toBe(36);
    expect(binGeom.boundsTree).toBeInstanceOf(MeshBVH);

    disposeLoadedMesh(binaryAsset);

    // 2. ASCII STL: 45 × 30 × 12 mm rectangular prism
    const asciiStl = buildAsciiBoxStlBuffer(45, 30, 12);
    const asciiAsset = parseMeshArrayBuffer(asciiStl, 'Sensor_Bracket.STL');
    expect(asciiAsset.format).toBe('stl');
    expect(asciiAsset.boundingBoxMm).toEqual({ x: 45, y: 30, z: 12 });
    expect(asciiAsset.triangleCount).toBe(12);
    expect(asciiAsset.vertexCount).toBe(36);
    expect(asciiAsset.scaleWarning).toBeNull();
    expect(asciiAsset.geometries[0]?.getAttribute('normal')?.count).toBe(36);
    expect(asciiAsset.geometries[0]?.boundsTree).toBeInstanceOf(MeshBVH);

    disposeLoadedMesh(asciiAsset);
  });

  it('parses zipped .3mf archives, converts <model unit="inch"> by 25.4× into mm, applies build item transforms, and attaches MeshBVH', () => {
    // 1 × 2 × 0.5 inch prism translated by (+10, +20, +5) inches in <build><item transform="..." /></build>
    const threeMfBuffer = buildZipped3MfPrismBuffer({
      unit: 'inch',
      sizeX: 1,
      sizeY: 2,
      sizeZ: 0.5,
      buildTransform: '1 0 0 0 1 0 0 0 1 10 20 5',
    });

    const asset = parseMeshArrayBuffer(threeMfBuffer, 'Cover.3mf');

    expect(asset.format).toBe('3mf');
    expect(asset.boundingBoxMm.x).toBeCloseTo(25.4, 4);
    expect(asset.boundingBoxMm.y).toBeCloseTo(50.8, 4);
    expect(asset.boundingBoxMm.z).toBeCloseTo(12.7, 4);
    // Verify both build-item translation (10, 20, 5 in) and unit scale (×25.4 mm/in) were applied
    expect(asset.min.x).toBeCloseTo(254, 3);
    expect(asset.min.y).toBeCloseTo(508, 3);
    expect(asset.min.z).toBeCloseTo(127, 3);
    expect(asset.max.x).toBeCloseTo(279.4, 3);
    expect(asset.max.y).toBeCloseTo(558.8, 3);
    expect(asset.max.z).toBeCloseTo(139.7, 3);
    expect(asset.triangleCount).toBe(12);
    expect(asset.scaleWarning).toBeNull();
    expect(asset.geometries.length).toBeGreaterThanOrEqual(1);
    expect(asset.geometries[0]?.boundsTree).toBeInstanceOf(MeshBVH);

    disposeLoadedMesh(asset);
  });

  it('flags CAD unit/scaling mistakes accurately in detectMeshScaleWarning', () => {
    // < 1.0 mm -> LIKELY_METERS (error)
    const metersWarn = detectMeshScaleWarning({ x: 0.08, y: 0.05, z: 0.03 });
    expect(metersWarn).toMatchObject({
      code: 'LIKELY_METERS',
      severity: 'error',
    });

    // 1.0–4.0 mm -> POSSIBLE_INCHES_OR_CM (warning)
    const inchesWarn = detectMeshScaleWarning({ x: 2.5, y: 1.8, z: 1.2 });
    expect(inchesWarn).toMatchObject({
      code: 'POSSIBLE_INCHES_OR_CM',
      severity: 'warning',
    });

    // Standard mechanical engineering dimensions -> null
    expect(detectMeshScaleWarning({ x: 85, y: 60, z: 32 })).toBeNull();
    expect(detectMeshScaleWarning({ x: 4.0, y: 4.0, z: 4.0 })).toBeNull();
    expect(detectMeshScaleWarning({ x: 1000, y: 250, z: 250 })).toBeNull();

    // > 1000 mm -> EXCEEDS_BUILD_VOLUME (warning)
    const oversizedWarn = detectMeshScaleWarning({ x: 1500, y: 800, z: 400 });
    expect(oversizedWarn).toMatchObject({
      code: 'EXCEEDS_BUILD_VOLUME',
      severity: 'warning',
    });
  });

  it('explicitly disposes geometries, clears MeshBVH boundsTree, disposes materials & textures, and is idempotent (Rule 3)', () => {
    const asset = parseMeshArrayBuffer(buildBinaryBoxStlBuffer(50, 40, 20), 'Housing.stl');
    const geometry = asset.geometries[0]!;
    expect(geometry.boundsTree).toBeInstanceOf(MeshBVH);

    const texture = new THREE.Texture();
    const material = new THREE.MeshStandardMaterial({ map: texture });
    asset.materials.push(material);
    asset.parts[0]!.material = material;

    const geomDisposeSpy = vi.spyOn(geometry, 'dispose');
    const matDisposeSpy = vi.spyOn(material, 'dispose');
    const texDisposeSpy = vi.spyOn(texture, 'dispose');

    disposeLoadedMesh(asset);

    expect(geomDisposeSpy).toHaveBeenCalledTimes(1);
    expect(geometry.boundsTree).toBeUndefined();
    expect(matDisposeSpy).toHaveBeenCalledTimes(1);
    expect(texDisposeSpy).toHaveBeenCalledTimes(1);
    expect(asset.disposed).toBe(true);

    // Calling disposeLoadedMesh a second time (or with null/undefined) is a safe no-op
    disposeLoadedMesh(asset);
    disposeLoadedMesh(null);
    disposeLoadedMesh(undefined);

    expect(geomDisposeSpy).toHaveBeenCalledTimes(1);
    expect(matDisposeSpy).toHaveBeenCalledTimes(1);
    expect(texDisposeSpy).toHaveBeenCalledTimes(1);
  });

  it('streams directly via fetchAndParseMesh (200 OK vs 404 R2 error) and rejects invalid extensions or 0-byte buffers', async () => {
    const stlBuffer = buildBinaryBoxStlBuffer(30, 20, 10);
    const r2Url =
      'https://demoaccount123.r2.cloudflarestorage.com/git-for-cad-dev/blobs/abc123?X-Amz-Signature=deadbeef';

    const okFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(stlBuffer, { status: 200, statusText: 'OK' }),
    );

    const parsed = await fetchAndParseMesh(r2Url, 'Mount.stl', okFetch);
    expect(okFetch).toHaveBeenCalledTimes(1);
    expect(okFetch).toHaveBeenCalledWith(r2Url, { method: 'GET' });
    expect(parsed.boundingBoxMm).toEqual({ x: 30, y: 20, z: 10 });
    disposeLoadedMesh(parsed);

    const notFoundFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response('NoSuchKey', { status: 404, statusText: 'Not Found' }),
    );
    await expect(fetchAndParseMesh(r2Url, 'Missing.stl', notFoundFetch)).rejects.toThrow(
      /Failed to download mesh "Missing\.stl" from R2 \(404 Not Found\)/,
    );

    expect(() => parseMeshArrayBuffer(new ArrayBuffer(0), 'Empty.stl')).toThrow(/0 bytes/i);
    expect(() => parseMeshArrayBuffer(stlBuffer, 'Chassis.SLDPRT')).toThrow(
      /Unsupported mesh file format/i,
    );
  });
});

describe('Sprint 2 — client-zip Direct-from-R2 Print Pack Streaming & api.getPrintPack', () => {
  afterEach(() => {
    clearD1Bookmark();
    vi.restoreAllMocks();
  });

  it('constructs exact query strings in api.getPrintPack for default, snapshotId, and strict modes', async () => {
    const dummyPack: PrintPackResponse = {
      projectId: 'proj-1',
      projectSlug: 'mars-rover',
      snapshotId: 'snap-v1',
      versionNumber: 1,
      archiveFilename: 'mars-rover-v1-print-pack.zip',
      isPrintReady: true,
      totalPrintableBytes: 1024,
      files: [],
      blockedParts: [],
      excludedParts: [],
    };

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(async () =>
        new Response(JSON.stringify(dummyPack), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

    await api.getPrintPack('mars-rover');
    expect(fetchSpy.mock.calls[0]?.[0]).toBe('/api/projects/mars-rover/print-pack');

    await api.getPrintPack('mars-rover', { snapshotId: 'snap-v1', strict: true });
    expect(fetchSpy.mock.calls[1]?.[0]).toBe(
      '/api/projects/mars-rover/print-pack?snapshotId=snap-v1&strict=true',
    );

    await api.getPrintPack('mars-rover', { strict: false });
    expect(fetchSpy.mock.calls[2]?.[0]).toBe('/api/projects/mars-rover/print-pack?strict=false');
  });

  it('streams printable meshes directly from presigned R2 URLs into a canonical .zip Blob without version suffixes', async () => {
    const chassisBytes = new Uint8Array(buildBinaryBoxStlBuffer(60, 40, 15));
    const coverBytes = new Uint8Array(
      buildZipped3MfPrismBuffer({ unit: 'millimeter', sizeX: 40, sizeY: 40, sizeZ: 10 }),
    );

    const chassisR2Url =
      'https://demoaccount123.r2.cloudflarestorage.com/git-for-cad-dev/blobs/' +
      'a'.repeat(64) +
      '?X-Amz-Signature=111';
    const coverR2Url =
      'https://demoaccount123.r2.cloudflarestorage.com/git-for-cad-dev/blobs/' +
      'b'.repeat(64) +
      '?X-Amz-Signature=222';

    const pack: PrintPackResponse = {
      projectId: 'proj-rover',
      projectSlug: 'mars-rover',
      snapshotId: 'snap-v1',
      versionNumber: 1,
      archiveFilename: 'mars-rover-v1-print-pack.zip',
      isPrintReady: true,
      totalPrintableBytes: chassisBytes.byteLength + coverBytes.byteLength,
      files: [
        {
          partId: 'part-1',
          partSlug: 'chassis',
          filename: 'Chassis.stl',
          sha256: 'a'.repeat(64),
          sizeBytes: chassisBytes.byteLength,
          state: 'SYNCED',
          meshVersion: 1,
          downloadUrl: chassisR2Url,
        },
        {
          partId: 'part-2',
          partSlug: 'cover_imported',
          filename: 'Cover.3mf',
          sha256: 'b'.repeat(64),
          sizeBytes: coverBytes.byteLength,
          state: 'MESH_ONLY',
          meshVersion: 1,
          downloadUrl: coverR2Url,
        },
      ],
      blockedParts: [],
      excludedParts: [
        {
          partId: 'part-3',
          partSlug: 'rover_assy',
          cadFilename: 'Rover.SLDASM',
          isAssembly: true,
          reason: 'NON_PRINTABLE_REFERENCE',
        },
      ],
    };

    const requestedUrls: string[] = [];
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url === chassisR2Url) {
        return new Response(chassisBytes.slice(), { status: 200, statusText: 'OK' });
      }
      if (url === coverR2Url) {
        return new Response(coverBytes.slice(), { status: 200, statusText: 'OK' });
      }
      return new Response('Not Found', { status: 404, statusText: 'Not Found' });
    });

    const progressEvents: PrintPackStreamProgress[] = [];
    const result = await streamPrintPackZip(pack, {
      fetchImpl,
      onProgress: (info) => progressEvents.push(info),
    });

    // 1. Direct-from-R2 invariant: only presigned R2 URLs fetched, zero /api/ proxy traffic
    expect(requestedUrls).toEqual([chassisR2Url, coverR2Url]);
    expect(requestedUrls.every((u) => !u.includes('/api/'))).toBe(true);

    // 2. Sequential progress callbacks
    expect(progressEvents).toEqual([
      { completedFiles: 1, totalFiles: 2, currentFilename: 'Chassis.stl' },
      { completedFiles: 2, totalFiles: 2, currentFilename: 'Cover.3mf' },
    ]);

    // 3. Unzip generated .zip Blob and assert canonical filenames + byte-for-byte fidelity
    expect(result.archiveFilename).toBe('mars-rover-v1-print-pack.zip');
    expect(result.fileCount).toBe(2);

    const zipBytes = new Uint8Array(await result.blob.arrayBuffer());
    const unzipped = unzipSync(zipBytes);
    expect(Object.keys(unzipped).sort()).toEqual(['Chassis.stl', 'Cover.3mf']);
    expect(unzipped['Chassis.stl']).toEqual(chassisBytes);
    expect(unzipped['Cover.3mf']).toEqual(coverBytes);
  });

  it('rejects cleanly when Print Pack files list is empty or when an R2 GET stream fails with 403/500', async () => {
    const emptyPack: PrintPackResponse = {
      projectId: 'proj-empty',
      projectSlug: 'mars-rover',
      snapshotId: 'snap-v1',
      versionNumber: 1,
      archiveFilename: 'mars-rover-v1-print-pack.zip',
      isPrintReady: false,
      totalPrintableBytes: 0,
      files: [],
      blockedParts: [],
      excludedParts: [],
    };

    await expect(streamPrintPackZip(emptyPack)).rejects.toThrow(
      /zero synced printable mesh files/i,
    );

    const packWithSingleFile: PrintPackResponse = {
      ...emptyPack,
      files: [
        {
          partId: 'part-1',
          partSlug: 'chassis',
          filename: 'Chassis.stl',
          sha256: 'c'.repeat(64),
          sizeBytes: 512,
          state: 'SYNCED',
          meshVersion: 1,
          downloadUrl: 'https://demoaccount123.r2.cloudflarestorage.com/git-for-cad-dev/blobs/expired',
        },
      ],
    };

    const forbiddenFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response('SignatureDoesNotMatch', { status: 403, statusText: 'Forbidden' }),
    );
    await expect(
      streamPrintPackZip(packWithSingleFile, { fetchImpl: forbiddenFetch }),
    ).rejects.toThrow(/Failed to stream "Chassis\.stl" from R2 \(403 Forbidden\)/);

    const serverErrorFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response('InternalError', { status: 500, statusText: 'Internal Server Error' }),
    );
    await expect(
      streamPrintPackZip(packWithSingleFile, { fetchImpl: serverErrorFetch }),
    ).rejects.toThrow(/Failed to stream "Chassis\.stl" from R2 \(500 Internal Server Error\)/);
  });
});

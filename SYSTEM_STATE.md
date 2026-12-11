# System State & Domain Architecture

## The Core Problem
Standard Git fails for mechanical engineers because CAD files (`.sldprt`, `.sldasm`) are binary blobs that cannot be three-way merged. Furthermore, 3D printing operators need tessellated meshes (`.stl` or `.3mf`), not parametric source files. When designers update a `.sldprt` but forget to export the `.stl`, the print shop manufactures the wrong geometry.

## The Solution: Content-Addressable Storage (CAS)
Git-for-CAD does not store folders. It stores deduplicated blobs in Cloudflare R2:
1. The client hashes every file (`SHA-256`) locally in the browser.
2. The Hono backend checks the D1 ledger. If the hash already exists in R2, the upload is skipped (zero bytes transferred). Otherwise, the backend returns an `aws4fetch` presigned `PUT` URL for `blobs/<sha256>`.
3. Each project version (`snapshot`) is an immutable manifest mapping canonical logical parts to their current `cad_hash` and `mesh_hash`.

## Cardinality & Scope Boundaries (MVP)
* **Strict `1:1` CAD-to-Mesh Mapping:** Each logical part holds at most **1 CAD file** and **1 Mesh file**. Multi-body parts printed as separate pieces must be exported and tracked as separate logical parts.
* **No Part Quantities:** The database and UI intentionally omit quantity multipliers. Print operators duplicate parts on the build plate inside Orca Slicer or Bambu Studio.

## The Two-Slot State Machine & `requires_mesh`
Every row in `parts` includes a `requires_mesh` boolean (default `true`):
* **Auto-Detection:** Automatically set to `false` when the uploaded CAD file is a SolidWorks assembly (`.sldasm`).
* **Manual Override:** Designers can toggle `requires_mesh` to `false` in the UI for non-printable reference components (e.g., an off-the-shelf motor `.step` file).

Every part tracks two blob slots (`cad_hash`, `mesh_hash`) along with the snapshot versions in which each slot was last updated (`cad_version`, `mesh_version`). The API derives each part's state dynamically:
* **`SYNCED`:**
  * `requires_mesh === false` and `cad_hash` exists (mesh slot is ignored), **OR**
  * `requires_mesh === true`, both `cad_hash` and `mesh_hash` exist, and `mesh_version >= cad_version`. (Ready to print).
* **`CAD_AHEAD`:** `requires_mesh === true` and `cad_hash` exists, while `mesh_hash` is missing or `cad_version > mesh_version`. (Blocks the part from entering the print queue).
* **`MESH_ONLY`:** Only `mesh_hash` exists (`cad_hash` is null). (Ready to print).

## Atomic Multi-Part Snapshots & Lock Lifecycle
* **Multi-Part Atomic Commits:** Designers can check out multiple parts simultaneously (e.g., 3 mating brackets), modify them locally, upload updated CAD/Mesh blobs, and hit **Commit** once with a single commit message (e.g., `"Widened chassis mounting holes"`). Using D1 `db.batch()`, the backend atomically creates one new snapshot (`v2`) that bumps the hashes for those 3 modified parts, carries forward `v1` hashes for all untouched parts, and releases the locks.
* **Non-Expiring Locks + Force-Unlock:** Locks never auto-expire on a timer so overnight modeling sessions never lose lock ownership. If a teammate goes offline or on vacation while holding a lock, a manual **Force-Unlock** button in the UI allows breaking the lock explicitly.

## Authentication & Roles
* **Auth Stack:** Better Auth backed by Cloudflare D1 supporting Email/Password and GitHub OAuth.
* **Roles:** Users carry a `role` column (`admin` | `member`). In Sprint 1 / MVP, permissions remain flat—any authenticated user can check out parts, commit snapshots, force-unlock, and download print packs—while keeping the schema ready for stricter role enforcement later.

## The Web Worker Diff Engine
To show operators what changed between `v1.stl` and `v2.stl`:
1. The UI passes raw `ArrayBuffer`s to a dedicated Web Worker.
2. The Worker runs `BufferGeometryUtils.mergeVertices()` to optimize the STL triangle soup.
3. The Worker builds `MeshBVH` (`three-mesh-bvh`) acceleration structures and runs bidirectional `closestPointToPoint` distance queries between `v1` and `v2`.
4. It computes signed distances to generate `Float32Array` vertex color maps (Green = added material, Red = removed material, Grey = unchanged).
5. Buffers return to the React UI via zero-copy Transferable Objects so the main thread never freezes.

## Assembly Downloads (`client-zip`) & 3D Mesh Inspection
* **On-Demand R3F 3D Mesh Viewer (`<Canvas frameloop="demand">`):** Designers and print operators can inspect any committed `.stl` or `.3mf` mesh directly in the browser via a presigned R2 `GET` URL. The viewer parses geometries with `STLLoader` / `ThreeMFLoader`, builds `MeshBVH` acceleration trees, renders on-demand (`0%` idle GPU loop) with explicit `dispose()` cleanup on part switch and unmount, and calculates exact `X × Y × Z mm` bounding-box dimensions with automatic unit/scaling mismatch warnings (catching meter/inch export mistakes before slicing).
* **Print Pack `.zip` Streaming (`GET /api/projects/:projectId/print-pack` + `client-zip`):** When an operator clicks **Download Print Pack**, the backend evaluates the snapshot manifest through `evaluateManifestReadiness` and generates presigned `GET` URLs strictly for printable, up-to-date meshes (`requires_mesh === true`, `mesh_hash IS NOT NULL`, and derived state in `SYNCED` or `MESH_ONLY`). `CAD_AHEAD` parts (`MISSING_MESH` or `STALE_MESH`) are blocked from the queue (and fail with `409 Conflict` when `?strict=true` is requested), while non-printable `.sldasm` assemblies and reference `.step` CAD files (`requires_mesh === false`) are automatically excluded. The browser uses `client-zip` to stream the verified meshes directly from R2 into a local `.zip` archive while preserving exact canonical filenames on disk, completely bypassing Worker RAM.
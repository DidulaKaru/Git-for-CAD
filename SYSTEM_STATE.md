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
To show engineers and print operators exact geometric changes between `vA` and `vB` (`.stl` or `.3mf`) without a SolidWorks license:
1. The Worker API (`GET /api/projects/:projectId/parts/:partId/revisions` & `/mesh-diff`) resolves part revision history, recommends the latest distinct mesh pair, flags bit-identical `SHA-256` hashes immediately, and presigns direct-from-R2 `GET` URLs for the baseline and target blobs.
2. The browser streams both binary `ArrayBuffer`s directly from R2 and transfers them zero-copy (`Transferable[]`) into a dedicated Web Worker (`diff.worker.ts`).
3. Inside the Worker, `computeGeometricDiff` (`diff-engine.ts`) strips split face normals and runs `BufferGeometryUtils.mergeVertices()` to weld triangle soup (~6× fewer unique vertices), computes outward face/vertex normals, and builds `MeshBVH` (`three-mesh-bvh`) acceleration trees on both welded geometries.
4. It executes allocation-free bidirectional `closestPointToPoint` signed-distance queries:
   * **Target (`vB`) → Baseline BVH (`vA`):** Classifies each target vertex against `toleranceMm` into **Green** (`+d > toleranceMm`, added material protruding outside `vA`), **Red** (`-d < -toleranceMm`, inward recessed cut/hole walls carved into `vA`), or **Grey** (`|d| <= toleranceMm`, unchanged geometry).
   * **Baseline (`vA`) → Target BVH (`vB`):** Extracts a z-fighting-free **Removed Ghost Overlay Mesh** containing only `vA` triangles whose material vanished outside `vB`, colored translucent **Red**.
5. Typed array buffers (`Float32Array` / `Uint32Array`) and deviation telemetry (`+maxAddedMm`, `-maxRemovedMm`, `% changed`, `ΔX/ΔY/ΔZ mm`, duration `ms`) return to React via zero-copy Transferable Objects and render in a persistent `<Canvas frameloop="demand">` viewport (`DiffViewer.tsx`) with live millimeter tolerance re-coloring and explicit unmount/switch disposal of workers, geometries, materials, and `MeshBVH` trees.

## Assembly Downloads (`client-zip`) & 3D Mesh Inspection
* **On-Demand R3F 3D Mesh Viewer (`<Canvas frameloop="demand">`):** Designers and print operators can inspect any committed `.stl` or `.3mf` mesh directly in the browser via a presigned R2 `GET` URL. The viewer parses geometries with `STLLoader` / `ThreeMFLoader`, builds `MeshBVH` acceleration trees, renders on-demand (`0%` idle GPU loop) with explicit `dispose()` cleanup on part switch and unmount, and calculates exact `X × Y × Z mm` bounding-box dimensions with automatic unit/scaling mismatch warnings (catching meter/inch export mistakes before slicing).
* **Print Pack `.zip` Streaming (`GET /api/projects/:projectId/print-pack` + `client-zip`):** When an operator clicks **Download Print Pack**, the backend evaluates the snapshot manifest through `evaluateManifestReadiness` and generates presigned `GET` URLs strictly for printable, up-to-date meshes (`requires_mesh === true`, `mesh_hash IS NOT NULL`, and derived state in `SYNCED` or `MESH_ONLY`). `CAD_AHEAD` parts (`MISSING_MESH` or `STALE_MESH`) are blocked from the queue (and fail with `409 Conflict` when `?strict=true` is requested), while non-printable `.sldasm` assemblies and reference `.step` CAD files (`requires_mesh === false`) are automatically excluded. The browser uses `client-zip` to stream the verified meshes directly from R2 into a local `.zip` archive while preserving exact canonical filenames on disk, completely bypassing Worker RAM.

## Zero-Install Local Folder Sync (File System Access API)
* **Live Local Directory Binding (`showDirectoryPicker` + `FileSystemObserver` + Polling Fallback):** Designers in Chrome/Edge link an assembly vault directly to their local Windows CAD workspace folder without installing a desktop daemon. `FileSystemObserver` events and a lightweight `(name, size, lastModified)` metadata polling fallback detect local `Ctrl+S` saves automatically with a `300 ms` debounce window.
* **SolidWorks Noise & Thumbnail Filtering:** Both the watcher and Worker delta planner (`classifyLocalDirectoryEntry`) actively ignore SolidWorks `~$*.sldprt` / `~$*.sldasm` lock files, journal/backup files (`swxJRNL.swj`, `*.bak`, `*.tmp`), OS/Explorer thumbnail caches (`Thumbs.db`, `ehthumbs.db`, `.DS_Store`, `.png`/`.bmp` preview sidecars), and transient `0`-byte mid-save truncations. A two-tier `(size, lastModified) -> sha256` Web Crypto cache avoids redundant disk re-hashing and suppresses no-op timestamp touches whose `SHA-256` matches `HEAD`.
* **Atomic Delta Push & Canonical Pull:** Local files pair `1:1` by canonical `part_slug` (auto-marking `.sldasm` as `requires_mesh = false` and flagging any `1:1` cardinality collisions or teammate check-out lock conflicts). **Sync Push** uploads only modified `SHA-256` blobs directly to R2 before committing one atomic `db.batch()` snapshot, while **Sync Pull** (`POST /api/projects/:projectId/sync/presign-pull`) streams missing remote CAD and Mesh blobs directly from R2 into their exact canonical filenames on disk so SolidWorks `.sldasm` references never break.
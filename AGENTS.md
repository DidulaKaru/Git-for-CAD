# Antigravity IDE - Agent Invariants

You are building **Git-for-CAD**, an open-source, content-addressable version control system for multi-part mechanical engineering and 3D printing workflows.

## Tech Stack
* **Repo & Deployment Topology:** Single Vite + Hono Cloudflare Worker using Cloudflare Workers Static Assets (`wrangler.toml`), serving the React SPA and `/api/*` routes from the same origin (zero API CORS).
* **Frontend:** React 19, Vite, Tailwind CSS v4, shadcn/ui.
* **3D Engine:** `@react-three/fiber` (>=9.8.0), `@react-three/drei`, `three-mesh-bvh`.
* **API / Edge:** Hono (TypeScript) with Zod RPC.
* **Auth:** Better Auth backed by Cloudflare D1 (Email/Password + GitHub OAuth), with `role` (`admin` | `member`) stored on users (flat permissions in MVP).
* **Database:** Cloudflare D1 with Drizzle ORM.
* **Storage:** Cloudflare R2 via `aws4fetch` presigned URLs (using a live R2 Dev bucket in local development).

## CRITICAL CODING RULES

### 1. Database & Concurrency (Cloudflare D1)
* D1 does not support `SELECT ... FOR UPDATE`. All file check-out locks MUST be implemented using an optimistic compare-and-swap `UPDATE` / `INSERT` query.
* You MUST always assert `result.meta.changes === 1` after a lock mutation. D1 will return `success: true` even if the `WHERE` clause matched zero rows during a lock race.
* Locks MUST NEVER auto-expire (designers keep parts checked out overnight). Provide an explicit manual **Force-Unlock** action so admins/teammates can break stale locks.
* Multi-part commits MUST be atomic across multiple checked-out parts using D1 `db.batch([...])`—creating a single new snapshot (`vN`), carrying forward unchanged part hashes from `vN-1`, verifying lock ownership, and releasing committed locks together.
* Always use D1 Session Bookmarks for read-after-write consistency, as D1 read replicas can lag.

### 2. File Storage, R2 & Domain Scope
* NEVER proxy binary CAD or mesh files (`.sldprt`, `.sldasm`, `.step`, `.stl`, `.3mf`) through the Hono API.
* All uploads and downloads must use `aws4fetch` to generate presigned `PUT` / `GET` URLs. The browser streams directly to/from R2.
* Local development MUST target a real Cloudflare R2 Dev bucket (do not use Miniflare's local R2 simulator for presigned URLs, as it does not replicate S3 signature validation).
* All files in R2 are stored immutably, keyed ONLY by their SHA-256 hash (e.g., `blobs/a1b2c3...`).
* Enforce strict `1 CAD file = 1 Mesh file` cardinality per logical part in the MVP, and do NOT store part print quantities (duplication belongs in the slicer).
* `parts.requires_mesh` defaults to `true`, auto-sets to `false` when uploading `.sldasm` files, and can be manually toggled to `false` for non-printable reference CAD (e.g., `.step` motors). When `requires_mesh === false`, the part resolves immediately to `SYNCED` if `cad_hash` exists, and is excluded from Print Pack `.zip` downloads.

### 3. WebGL & React Three Fiber
* The main `<Canvas>` MUST use `frameloop="demand"`. Do not use continuous rendering. Only call `invalidate()` when camera angles change or a mesh finishes loading.
* Always explicitly call `dispose()` on geometries, materials, and BVH bounds trees when a component unmounts to prevent WebGL context loss.

### 4. SolidWorks File System Quirks
* Any local file-watcher or sync logic MUST explicitly ignore files starting with `~$` (SolidWorks temporary lock files).
* Never append version numbers to filenames on disk. Files must retain their exact `part_slug` (e.g., `chassis.sldprt`) so SolidWorks assembly (`.sldasm`) references do not break.
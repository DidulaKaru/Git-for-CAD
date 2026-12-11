# CADVault (Open-Source CAD-to-Print PDM)

CADVault is a self-hostable, content-addressed version control system built specifically for multi-part mechanical engineering and 3D printing workflows. 

It solves the "WhatsApp patch problem" where teams building assemblies in SolidWorks lose track of which `.sldprt` files changed, forget to export updated `.stl` meshes, and accidentally manufacture outdated revisions. Unlike Git—which fails on binary merge conflicts and lacks native 3D awareness—CADVault treats CAD as source and Mesh as build artifact, providing atomic file locking, exact mesh derivation states, and in-browser 3D geometric diffing.

## The Problem
* **Binary Merge Failures:** Plain Git cannot merge two `.sldprt` files. Parallel edits destroy work.
* **Source-to-Mesh Drift:** Designers iterate on a `.sldprt` but forget to export the `.stl`. The print operator unknowingly slices the stale mesh.
* **Broken Assemblies:** Appending `_v2` to filenames breaks SolidWorks `.sldasm` internal references.
* **Visual Blindness:** Standard file storage cannot tell a print operator if a new `.stl` merely added a cosmetic fillet or shifted a mounting hole by 0.5mm.

## The Solution
CADVault replaces generic file syncing with a **Two-Slot State Machine** and **Content-Addressable Storage (CAS)**:
1. **Atomic Part Locking:** Designers "Check Out" a part. Nobody else can overwrite it until they check it back in.
2. **Two-Slot Pairing:** Every part tracks its CAD source (`.sldprt` or `.step`) and its printable artifact (`.3mf` or `.stl`). The system automatically warns if the CAD file is newer than the printable mesh.
3. **Browser-Based 3D Diffing:** Visualizes exact material added (green) and removed (red) between revisions directly in the browser using WebGL and Bounding Volume Hierarchies (BVH).
4. **Zero-Duplicate Storage:** Files are stored by their SHA-256 hash. If an assembly has 15 parts and only 1 changes, the other 14 take up zero extra bytes on upload or storage.
5. **One-Click Print Packs:** Print operators download a dynamically generated `.zip` containing only the latest, verified-sync `.stl` files.

## Tech Stack
Engineered for zero-maintenance, near-zero-cost serverless deployment:
* **Frontend:** React 19, Vite, Tailwind CSS v4, shadcn/ui.
* **3D Engine:** React Three Fiber (R3F), `three-mesh-bvh` (running in Web Workers).
* **API & Edge Compute:** Hono (TypeScript) on Cloudflare Workers.
* **Database & Ledger:** Cloudflare D1 (SQLite) with Drizzle ORM.
* **Blob Storage:** Cloudflare R2 via presigned URLs (files stream directly from browser to storage).

## License
Choose one prior to initial commit:
* **AGPL v3:** (Recommended if you plan to launch a hosted SaaS version later to prevent cloud providers from cloning it).
* **Apache 2.0:** (Recommended if your primary goal is maximum adoption across corporate hardware engineering teams).
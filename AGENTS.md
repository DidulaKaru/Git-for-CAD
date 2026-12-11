# Architectural Invariants
* Stack: Hono, Drizzle ORM, React 19, Vite, Tailwind v4, shadcn/ui.
* Database: Cloudflare D1. Use D1 session bookmarks for read-your-own-writes consistency.
* Lock Writes: Always verify `meta.changes === 1` on D1 lock updates. 
* File Storage: Never proxy binary CAD files through the API. Always use Cloudflare R2 presigned URLs (`aws4fetch`) for PUT and GET.
* 3D Viewer: Use `@react-three/fiber` >= 9.8.0. The `<Canvas>` must use `frameloop="demand"`.
* Memory: Always call `dispose()` on Three.js geometries and materials when unmounting.
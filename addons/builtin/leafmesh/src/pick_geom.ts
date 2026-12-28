/**
 * The CPU half of picking (P11 §8): ray/triangle intersection and screen-space
 * element queries over a LeafMesh, with the viewport injected as a projector
 * callback so nothing here reaches into `scripts/`.
 *
 * Brute force throughout, which P11 §8 chose deliberately: LeafMesh declines
 * the spatial-acceleration capability rather than faking one, and the geometry
 * contract exposes queries and never structures — so every function here can
 * grow an acceleration tree later without a caller noticing.
 */

import {ELEM_NONE, LeafMesh} from './topo.js'
import type {Tri, TriangulationCache} from './triangulate.js'

/** The three pickable domains, tagged the way `ScreenPickResult` consumers narrow. */
export type PickDomainName = 'vert' | 'edge' | 'face'

/**
 * A LeafMesh area-pick hit (`ScreenPickResult.elements` entry). LeafMesh
 * elements are integer handles, so the domain has to travel with the index —
 * the same shape LiteMesh uses, for the same reason.
 */
export interface LeafMeshPickElem {
  type: PickDomainName
  index: number
}

/** A point projected into view-local screen space. */
export interface ProjectedPoint {
  x: number
  y: number
  /** Camera-space depth; larger is further away. */
  depth: number
}

/**
 * Object-local point → screen. Returns `undefined` for anything at or behind
 * the eye, which is the caller's cue to drop the candidate rather than pick a
 * mirrored ghost of it.
 */
export type Projector = (x: number, y: number, z: number) => ProjectedPoint | undefined

export interface PickCandidate extends LeafMeshPickElem {
  /** Screen-space pixels from the query point (for a rect, from its centre). */
  dis: number
  depth: number
  /** The object-local point of the element that `dis` was measured to. */
  co: [number, number, number]
}

/**
 * A read-only 3-component point. Deliberately not `ArrayLike<number>`: path.ux
 * vectors type indices past their length as `number | undefined`, so they do
 * not satisfy it, and every caller here is passing exactly three components.
 */
export type Point3 = Readonly<{0: number; 1: number; 2: number}>

/** How the view shows the object, in both directions. */
export interface PickView {
  project: Projector
  /** Screen → object-local point, the inverse of `project`. */
  unproject(x: number, y: number, depth: number): Point3
  /** The ray from the near plane through a pixel, in object-local space. */
  ray(x: number, y: number): {origin: Point3; dir: Point3}
}

/** A surface hit from {@link rayCastMesh}. */
export interface RayHit {
  /** Parametric distance along `dir`, which need not be unit length. */
  t: number
  f: number
  /** Object-local hit point. */
  co: [number, number, number]
}

/** Rays this close to parallel with a triangle's plane count as misses. */
const RAY_EPS = 1e-9

/** How many pixels the pointer can miss an element by, when it picks one. */
export const PICK_RADIUS = 25

/** How much nearer a surface must be to hide a point, as a fraction of the distance to the point. */
const HIDDEN_SLACK = 1e-4

/** Halvings to find where an edge passes the eye. */
const CLIP_STEPS = 24

/** Möller–Trumbore: where along `dir` the ray meets the triangle, or undefined for a miss. */
function rayTriangle(co: LeafMesh['v']['co'], tri: Tri, origin: Point3, dir: Point3): number | undefined {
  const a = tri.v[0] * 3
  const b = tri.v[1] * 3
  const c = tri.v[2] * 3

  const e1x = co[b] - co[a]
  const e1y = co[b + 1] - co[a + 1]
  const e1z = co[b + 2] - co[a + 2]
  const e2x = co[c] - co[a]
  const e2y = co[c + 1] - co[a + 1]
  const e2z = co[c + 2] - co[a + 2]

  const px = dir[1] * e2z - dir[2] * e2y
  const py = dir[2] * e2x - dir[0] * e2z
  const pz = dir[0] * e2y - dir[1] * e2x

  const det = e1x * px + e1y * py + e1z * pz
  if (det > -RAY_EPS && det < RAY_EPS) {
    return undefined
  }

  const inv = 1.0 / det
  const tx = origin[0] - co[a]
  const ty = origin[1] - co[a + 1]
  const tz = origin[2] - co[a + 2]

  const u = (tx * px + ty * py + tz * pz) * inv
  if (u < 0 || u > 1) {
    return undefined
  }

  const qx = ty * e1z - tz * e1y
  const qy = tz * e1x - tx * e1z
  const qz = tx * e1y - ty * e1x

  const v = (dir[0] * qx + dir[1] * qy + dir[2] * qz) * inv
  if (v < 0 || u + v > 1) {
    return undefined
  }

  const t = (e2x * qx + e2y * qy + e2z * qz) * inv
  return t > RAY_EPS ? t : undefined
}

/**
 * Every triangle of every live face, nearest hit in front of `origin` wins.
 * Both `origin` and `dir` are object-local.
 */
export function rayCastMesh(
  mesh: LeafMesh,
  cache: TriangulationCache,
  origin: Point3,
  dir: Point3
): RayHit | undefined {
  const co = mesh.v.co
  let best: RayHit | undefined

  for (const f of mesh.f) {
    for (const tri of cache.get(mesh, f)) {
      const t = rayTriangle(co, tri, origin, dir)
      if (t === undefined || (best !== undefined && t >= best.t)) {
        continue
      }

      best = {
        t,
        f,
        co: [origin[0] + dir[0] * t, origin[1] + dir[1] * t, origin[2] + dir[2] * t],
      }
    }
  }

  return best
}

/**
 * The object-local point that stands in for an element in the area queries: the
 * vertex itself, an edge's midpoint, a face's outer-ring centroid. `false` means the
 * element carries no usable geometry (an empty face, a half-built edge).
 */
export function elementPoint(
  mesh: LeafMesh,
  domain: PickDomainName,
  index: number,
  out: [number, number, number]
): boolean {
  const co = mesh.v.co

  if (domain === 'vert') {
    out[0] = co[index * 3]
    out[1] = co[index * 3 + 1]
    out[2] = co[index * 3 + 2]
    return true
  }

  if (domain === 'edge') {
    const v1 = mesh.e.v1[index]
    const v2 = mesh.e.v2[index]
    if (v1 === ELEM_NONE || v2 === ELEM_NONE) {
      return false
    }
    out[0] = (co[v1 * 3] + co[v2 * 3]) * 0.5
    out[1] = (co[v1 * 3 + 1] + co[v2 * 3 + 1]) * 0.5
    out[2] = (co[v1 * 3 + 2] + co[v2 * 3 + 2]) * 0.5
    return true
  }

  // The outer ring alone: a face with a hole should answer with a point on the
  // material, not one dragged toward the middle of the hole.
  const l = mesh.f.l[index]
  if (l === ELEM_NONE) {
    return false
  }

  let n = 0
  out[0] = out[1] = out[2] = 0
  for (const c of mesh.loopCorners(l)) {
    const v = mesh.c.v[c]
    out[0] += co[v * 3]
    out[1] += co[v * 3 + 1]
    out[2] += co[v * 3 + 2]
    n++
  }
  if (n === 0) {
    return false
  }

  out[0] /= n
  out[1] /= n
  out[2] /= n
  return true
}

/** Live handles of one domain, in handle order. */
function* domainElements(mesh: LeafMesh, domain: PickDomainName): Generator<number> {
  if (domain === 'vert') {
    yield* mesh.v
  } else if (domain === 'edge') {
    yield* mesh.e
  } else {
    yield* mesh.f
  }
}

/** Project every live element of `domains` and hand each to `accept`. */
function forEachProjected(
  mesh: LeafMesh,
  project: Projector,
  domains: readonly PickDomainName[],
  accept: (domain: PickDomainName, index: number, p: ProjectedPoint, co: [number, number, number]) => void
): void {
  const co: [number, number, number] = [0, 0, 0]

  for (const domain of domains) {
    for (const index of domainElements(mesh, domain)) {
      if (!elementPoint(mesh, domain, index, co)) {
        continue
      }
      const p = project(co[0], co[1], co[2])
      if (p !== undefined) {
        accept(domain, index, p, co)
      }
    }
  }
}

/** Every element of `domains` within `radius` pixels of (`mx`, `my`), nearest first. */
export function pickScreenCircle(
  mesh: LeafMesh,
  project: Projector,
  domains: readonly PickDomainName[],
  mx: number,
  my: number,
  radius: number
): PickCandidate[] {
  const out: PickCandidate[] = []

  forEachProjected(mesh, project, domains, (type, index, p, co) => {
    const dx = p.x - mx
    const dy = p.y - my
    const dis = Math.sqrt(dx * dx + dy * dy)
    if (dis <= radius) {
      out.push({type, index, dis, depth: p.depth, co: [co[0], co[1], co[2]]})
    }
  })

  out.sort((a, b) => a.dis - b.dis)
  return out
}

/**
 * Every element of `domains` inside the screen rect, ordered by distance from
 * its centre — the same metric the BREP mesh addon reports for a rect pick.
 */
export function pickScreenRect(
  mesh: LeafMesh,
  project: Projector,
  domains: readonly PickDomainName[],
  minX: number,
  minY: number,
  maxX: number,
  maxY: number
): PickCandidate[] {
  const cx = (minX + maxX) * 0.5
  const cy = (minY + maxY) * 0.5
  const out: PickCandidate[] = []

  forEachProjected(mesh, project, domains, (type, index, p, co) => {
    if (p.x < minX || p.x > maxX || p.y < minY || p.y > maxY) {
      return
    }
    const dx = p.x - cx
    const dy = p.y - cy
    out.push({type, index, dis: Math.sqrt(dx * dx + dy * dy), depth: p.depth, co: [co[0], co[1], co[2]]})
  })

  out.sort((a, b) => a.dis - b.dis)
  return out
}

/** Both ends of an edge on the screen, cut off where the edge passes the eye. */
function projectEdge(mesh: LeafMesh, project: Projector, e: number): [ProjectedPoint, ProjectedPoint] | undefined {
  const v1 = mesh.e.v1[e]
  const v2 = mesh.e.v2[e]
  if (v1 === ELEM_NONE || v2 === ELEM_NONE) {
    return undefined
  }

  const co = mesh.v.co
  const at = (s: number) => {
    const mix = (axis: number) => co[v1 * 3 + axis] * (1 - s) + co[v2 * 3 + axis] * s
    return project(mix(0), mix(1), mix(2))
  }

  const p1 = at(0)
  const p2 = at(1)
  if (p1 !== undefined && p2 !== undefined) {
    return [p1, p2]
  }
  let end = p1 ?? p2
  if (end === undefined) {
    return undefined
  }

  const front = end
  let seen = p1 === undefined ? 1 : 0
  let unseen = 1 - seen
  for (let i = 0; i < CLIP_STEPS; i++) {
    const mid = (seen + unseen) * 0.5
    const p = at(mid)
    if (p === undefined) {
      unseen = mid
    } else {
      seen = mid
      end = p
    }
  }
  return [front, end]
}

/** Every edge that passes within `radius` pixels of (`mx`, `my`), nearest first. */
function edgesNear(mesh: LeafMesh, view: PickView, mx: number, my: number, radius: number): PickCandidate[] {
  const out: PickCandidate[] = []

  for (const index of mesh.e) {
    const ends = projectEdge(mesh, view.project, index)
    if (ends === undefined) {
      continue
    }

    const [a, b] = ends
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len2 = dx * dx + dy * dy
    const s = len2 > 0 ? Math.min(Math.max(((mx - a.x) * dx + (my - a.y) * dy) / len2, 0), 1) : 0
    const x = a.x + dx * s
    const y = a.y + dy * s
    const dis = Math.hypot(x - mx, y - my)

    if (dis <= radius) {
      // depth is linear on the screen, so it interpolates along the projected edge
      const depth = a.depth + (b.depth - a.depth) * s
      const co = view.unproject(x, y, depth)
      out.push({type: 'edge', index, dis, depth, co: [co[0], co[1], co[2]]})
    }
  }

  out.sort((a, b) => a.dis - b.dis)
  return out
}

/** The triangles that can cover a point within `radius` pixels of (`mx`, `my`). */
function trianglesNear(
  mesh: LeafMesh,
  cache: TriangulationCache,
  project: Projector,
  mx: number,
  my: number,
  radius: number
): Tri[] {
  const co = mesh.v.co
  // which sides of the circle's bounds each vertex is outside of, or 0 for one behind the eye
  const outside = new Uint8Array(co.length / 3)
  for (const v of mesh.v) {
    const p = project(co[v * 3], co[v * 3 + 1], co[v * 3 + 2])
    if (p !== undefined) {
      outside[v] =
        (p.x < mx - radius ? 1 : 0) |
        (p.x > mx + radius ? 2 : 0) |
        (p.y < my - radius ? 4 : 0) |
        (p.y > my + radius ? 8 : 0)
    }
  }

  const out: Tri[] = []
  for (const f of mesh.f) {
    for (const tri of cache.get(mesh, f)) {
      if ((outside[tri.v[0]] & outside[tri.v[1]] & outside[tri.v[2]]) === 0) {
        out.push(tri)
      }
    }
  }
  return out
}

/** Whether one of `tris` is in front of the candidate. Its own triangles do not count. */
function isHidden(mesh: LeafMesh, view: PickView, cand: PickCandidate, tris: readonly Tri[]): boolean {
  const p = view.project(cand.co[0], cand.co[1], cand.co[2])
  if (p === undefined) {
    return true
  }

  const {origin} = view.ray(p.x, p.y)
  const dir: Point3 = [cand.co[0] - origin[0], cand.co[1] - origin[1], cand.co[2] - origin[2]]
  const own = cand.type === 'edge' ? [mesh.e.v1[cand.index], mesh.e.v2[cand.index]] : [cand.index]

  return tris.some((tri) => {
    if (own.every((v) => tri.v.includes(v))) {
      return false
    }
    const t = rayTriangle(mesh.v.co, tri, origin, dir)
    return t !== undefined && t < 1 - HIDDEN_SLACK
  })
}

/**
 * What a click at (`mx`, `my`) picks: the face under the pointer, or the visible
 * vertex or edge that is nearest to it, within `radius` pixels. An edge counts
 * over its whole length.
 */
export function pickNearest(
  mesh: LeafMesh,
  cache: TriangulationCache,
  view: PickView,
  domain: PickDomainName,
  mx: number,
  my: number,
  radius: number
): PickCandidate | undefined {
  if (domain === 'face') {
    const {origin, dir} = view.ray(mx, my)
    const hit = rayCastMesh(mesh, cache, origin, dir)
    const p = hit && view.project(hit.co[0], hit.co[1], hit.co[2])
    return hit && p && {type: 'face', index: hit.f, dis: 0, depth: p.depth, co: hit.co}
  }

  const cands =
    domain === 'vert'
      ? pickScreenCircle(mesh, view.project, ['vert'], mx, my, radius)
      : edgesNear(mesh, view, mx, my, radius)
  if (cands.length === 0) {
    return undefined
  }

  const tris = trianglesNear(mesh, cache, view.project, mx, my, radius)
  return cands.find((cand) => !isHidden(mesh, view, cand, tris))
}

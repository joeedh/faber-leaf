/**
 * The host-facing half of picking — P11 §8. Four `SceneObjectData` overrides,
 * geometric and addon-owned, per documentation/picking.md: there is no GPU
 * id-buffer to fall back on.
 *
 * Everything here is unprojection and result packing; the geometry itself lives
 * in `pick_geom.ts`, which imports nothing from `scripts/` and is unit-tested
 * directly. LeafMeshData delegates its four methods to the functions below.
 */

import type {FindNearestRet as FindNearestRetType, ScreenPickResult, SceneObject, View3D} from '@framework/api'
import {FindNearestRet, Matrix4, SelMask, Vector2, Vector3, Vector4} from '@framework/api'

import type {LeafMeshPickElem, PickCandidate, PickDomainName, PickView, Projector} from './pick_geom.js'
import {PICK_RADIUS, pickNearest, pickScreenCircle, pickScreenRect, rayCastMesh} from './pick_geom.js'
import type {LeafMesh} from './topo.js'
import type {TriangulationCache} from './triangulate.js'

/**
 * What the four entry points need from a LeafMeshData. Structural rather than a
 * class import, so `leafmesh.ts` can depend on this file without this file
 * depending back on it.
 */
export interface PickTarget {
  readonly lib_id: number
  readonly mesh: LeafMesh
  readonly triCache: TriangulationCache
  _ownSelectMask(): number
}

/** How near the clip planes the ray endpoints are unprojected from. */
const CLIP_D = 0.9999

function emptyResult(): ScreenPickResult {
  return {elements: [], elementObjects: [], elementDists: []}
}

/**
 * clip ← local. path.ux's `multiply` applies its argument first, so composing as
 * `load(rendermat).multiply(obmat)` is the object-then-camera order.
 */
function clipFromLocal(view3d: View3D, object: SceneObject): Matrix4 {
  const mat = new Matrix4(view3d.activeCamera.rendermat)
  mat.multiply(object.outputs.matrix.getValue())
  return mat
}

/**
 * How the view shows the object: a matrix from its local space to homogeneous
 * pixels, with y down. A tool can keep one, to pick again when the view has changed.
 */
export function pixelsFromLocal(view3d: View3D, object: SceneObject): Matrix4 {
  const [width, height] = view3d.size!
  const mat = new Matrix4()
  mat.translate(width * 0.5, height * 0.5, 0)
  mat.scale(width * 0.5, -height * 0.5, 1)
  mat.multiply(clipFromLocal(view3d, object))
  return mat
}

/**
 * Project object-local points straight to screen, skipping world space. `depth`
 * is NDC z, which orders hits under an orthographic camera too — `w` only does
 * so under perspective, and is used here purely to reject what sits behind the
 * eye.
 */
export function pixelProjector(mat: Matrix4): Projector {
  const tmp = new Vector4()

  return (x, y, z) => {
    tmp.loadXYZW(x, y, z, 1)
    tmp.multVecMatrix(mat)
    const w = tmp[3]
    return w > 0 ? {x: tmp[0] / w, y: tmp[1] / w, depth: tmp[2] / w} : undefined
  }
}

function localProjector(view3d: View3D, object: SceneObject): Projector {
  return pixelProjector(pixelsFromLocal(view3d, object))
}

/** Both directions of a matrix from {@link pixelsFromLocal}. */
export function pickView(mat: Matrix4): PickView {
  const imat = new Matrix4(mat)
  imat.invert()

  const unproject = (x: number, y: number, depth: number) => {
    const tmp = new Vector4().loadXYZW(x, y, depth, 1)
    tmp.multVecMatrix(imat)
    return new Vector3([tmp[0] / tmp[3], tmp[1] / tmp[3], tmp[2] / tmp[3]])
  }

  return {
    project: pixelProjector(mat),
    unproject,
    ray(x, y) {
      const origin = unproject(x, y, -CLIP_D)
      return {origin, dir: unproject(x, y, CLIP_D).sub(origin)}
    },
  }
}

/**
 * Which domains a mask asks for. Vertices when it names none, matching
 * LiteMesh: brush and box select are vertex-centric everywhere else too.
 */
export function wantedDomains(selectMask: number): PickDomainName[] {
  const out: PickDomainName[] = []

  if (selectMask & SelMask.VERTEX) {
    out.push('vert')
  }
  if (selectMask & SelMask.EDGE) {
    out.push('edge')
  }
  if (selectMask & SelMask.FACE) {
    out.push('face')
  }

  return out.length > 0 ? out : ['vert']
}

/** Does this mask address LeafMesh at all — as geometry, or as an object? */
function addressesUs(target: PickTarget, selectMask: number): boolean {
  return (selectMask & (SelMask.GEOM | target._ownSelectMask())) !== 0
}

function packResult(object: SceneObject, cands: readonly PickCandidate[]): ScreenPickResult {
  const elements: LeafMeshPickElem[] = []
  const elementObjects: SceneObject[] = []
  const elementDists: number[] = []

  for (const cand of cands) {
    elements.push({type: cand.type, index: cand.index})
    elementObjects.push(object)
    elementDists.push(cand.dis)
  }

  return {elements, elementObjects, elementDists}
}

/**
 * Object-level surface raycast (3D-cursor placement, transform snap): nearest
 * triangle hit, returned world-space with the camera distance in `dis`.
 */
export function castViewRay(
  target: PickTarget,
  view3d: View3D,
  object: SceneObject,
  selectMask: number,
  mpos: Vector2
): FindNearestRetType[] | undefined {
  if (!addressesUs(target, selectMask)) {
    return undefined
  }

  const {origin, dir} = pickView(pixelsFromLocal(view3d, object)).ray(mpos[0], mpos[1])
  const hit = rayCastMesh(target.mesh, target.triCache, origin, dir)
  if (hit === undefined) {
    return undefined
  }

  const world = new Vector3(hit.co)
  world.multVecMatrix(object.outputs.matrix.getValue())

  const ret = new FindNearestRet()
  ret.object = object
  ret._mesh = target.lib_id
  ret.p3d.load(world)

  const p2 = new Vector3(world)
  view3d.project(p2)
  ret.p2d.loadXY(p2[0], p2[1])

  const viewVec = new Vector3(view3d.getViewVec(mpos[0], mpos[1]))
  ret.dis = new Vector3(world).sub(view3d.activeCamera.pos).dot(viewVec)

  return [ret]
}

/**
 * What {@link pickNearest} picks in each requested domain, plus the object itself
 * when the mask asks for objects.
 */
export function findNearest(
  target: PickTarget,
  view3d: View3D,
  object: SceneObject,
  selectMask: number,
  mpos: Vector2,
  limit = PICK_RADIUS
): FindNearestRetType[] | undefined {
  if (!addressesUs(target, selectMask)) {
    return undefined
  }

  const view = pickView(pixelsFromLocal(view3d, object))
  const obmatrix = object.outputs.matrix.getValue()
  const rets: FindNearestRetType[] = []

  if (selectMask & SelMask.GEOM) {
    for (const domain of wantedDomains(selectMask)) {
      const cand = pickNearest(target.mesh, target.triCache, view, domain, mpos[0], mpos[1], limit)
      if (cand === undefined) {
        continue
      }

      const ret = new FindNearestRet<LeafMeshPickElem>()
      ret.object = object
      ret._mesh = target.lib_id
      ret.data = {type: cand.type, index: cand.index}
      ret.p3d.load(cand.co).multVecMatrix(obmatrix)
      ret.p2d.load(ret.p3d)
      view3d.project(ret.p2d)
      ret.dis = cand.dis
      rets.push(ret)
    }
  }

  // the object is as near as its nearest element, which can be a hidden one
  const [nearest] =
    selectMask & target._ownSelectMask()
      ? pickScreenCircle(target.mesh, view.project, wantedDomains(selectMask), mpos[0], mpos[1], limit)
      : []
  if (nearest !== undefined) {
    const ret = new FindNearestRet<SceneObject>()
    ret.object = object
    ret._mesh = target.lib_id
    ret.data = object
    ret.p3d.zero().multVecMatrix(obmatrix)
    ret.p2d.load(ret.p3d)
    view3d.project(ret.p2d)
    ret.dis = nearest.dis
    rets.push(ret)
  }

  return rets.length > 0 ? rets : undefined
}

/** Brush/circle select: every element whose representative point lands inside. */
export function castScreenCircle(
  target: PickTarget,
  view3d: View3D,
  object: SceneObject,
  selectMask: number,
  mpos: Vector2,
  radius: number
): ScreenPickResult {
  if (!addressesUs(target, selectMask)) {
    return emptyResult()
  }

  return packResult(
    object,
    pickScreenCircle(target.mesh, localProjector(view3d, object), wantedDomains(selectMask), mpos[0], mpos[1], radius)
  )
}

/** Box select, ordered by distance from the rect's centre. */
export function castScreenRect(
  target: PickTarget,
  view3d: View3D,
  object: SceneObject,
  selectMask: number,
  min: Vector2,
  max: Vector2
): ScreenPickResult {
  if (!addressesUs(target, selectMask)) {
    return emptyResult()
  }

  return packResult(
    object,
    pickScreenRect(
      target.mesh,
      localProjector(view3d, object),
      wantedDomains(selectMask),
      min[0],
      min[1],
      max[0],
      max[1]
    )
  )
}

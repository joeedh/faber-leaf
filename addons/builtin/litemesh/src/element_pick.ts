/**
 * What a tool keeps of the elements it picked, so that a reopened project finds them again.
 * All of it is in the object's space, because the view can have changed since, and because
 * saving a mesh can renumber its elements.
 */
import {PropertySlots, Vec3Property, Vector3} from '../../../../scripts/path.ux/scripts/pathux'
import type {SceneObject} from '../../../../scripts/sceneobject/sceneobject'
import type {View3D} from '../../../../scripts/editors/view3d/view3d'
import type {LiteMesh} from './litemesh'
import {localRay} from './pick_ray'

/** The inputs of a tool that picks one element. `dir` is zero until it has picked one. */
export interface ElementPickSlots extends PropertySlots {
  /** The ray to the face that has the element. */
  origin: Vec3Property
  dir: Vec3Property
  /** Which of the face's elements it is: a vertex by its position, an edge by its middle. */
  point: Vec3Property
}

export function elementPickInputs() {
  return {
    origin: new Vec3Property().private(),
    dir   : new Vec3Property().private(),
    point : new Vec3Property().private(),
  }
}

/** The vertices (domain 0) or the edges (domain 1) of a face, with the point that stands for each. */
function faceElements(mesh: LiteMesh, face: number, domain: number): {idx: number[]; points: Vector3[]} {
  const idxOut = mesh._intVecOut()
  const coOut = mesh._floatVecOut()
  const lists = mesh.mesh as unknown as Record<
    'faceVertList' | 'faceEdgeList',
    (face: number, idx: unknown, co: unknown) => void
  >

  if (domain === 0) {
    lists.faceVertList(face, idxOut.vec, coOut.vec)
  } else {
    lists.faceEdgeList(face, idxOut.vec, coOut.vec)
  }

  const idx = Array.from(idxOut.read())
  const co = Array.from(coOut.read())
  const points = idx.map((_, i) => {
    if (domain === 0) {
      return new Vector3(co.slice(i * 3, i * 3 + 3))
    }
    const a = new Vector3(co.slice(i * 6, i * 6 + 3))
    return a.add(new Vector3(co.slice(i * 6 + 3, i * 6 + 6))).mulScalar(0.5)
  })
  return {idx, points}
}

/** Picks the element of `domain` at a point in local mouse coords, and keeps it in `inputs`. */
export function pickElement(
  mesh: LiteMesh,
  view3d: View3D,
  object: SceneObject,
  domain: number,
  x: number,
  y: number,
  inputs: ElementPickSlots
): void {
  const {origin, dir} = localRay(view3d, object.outputs.matrix.getValue(), x, y)
  const face = mesh.pickFace(origin, dir)
  if (face < 0) {
    return
  }

  if (domain !== 2) {
    // in screen space, as the nearest in 3D can be the wrong one on a face seen from the side
    const elem = domain === 1 ? mesh.pickEdge(view3d, object, x, y) : mesh.pickVertScreen(view3d, object, x, y)
    const {idx, points} = faceElements(mesh, face, domain)
    const point = points[idx.indexOf(elem)]
    if (point === undefined) {
      return
    }
    inputs.point.setValue(point)
  }

  inputs.origin.setValue(origin)
  inputs.dir.setValue(dir)
}

/** The index of the element that {@link pickElement} kept in `inputs`, or -1. */
export function pickedElement(mesh: LiteMesh, domain: number, inputs: ElementPickSlots): number {
  const dir = inputs.dir.getValue()
  if (dir.dot(dir) === 0) {
    return -1
  }

  const face = mesh.pickFace(inputs.origin.getValue(), dir)
  if (face < 0 || domain === 2) {
    return face
  }

  const {idx, points} = faceElements(mesh, face, domain)
  return idx[nearestPoint(points, inputs.point.getValue())] ?? -1
}

function nearestPoint(points: Iterable<Vector3 | number[]>, target: Vector3): number {
  let best = -1
  let bestDist = Infinity
  let i = 0

  for (const point of points) {
    const dist = (point[0] - target[0]) ** 2 + (point[1] - target[1]) ** 2 + (point[2] - target[2]) ** 2
    if (dist < bestDist) {
      best = i
      bestDist = dist
    }
    i++
  }
  return best
}

/** Numbers per vertex in a list of vertices that a tool keeps: its index and its position. */
export const VERT_REF_SIZE = 4

/** What to keep of a vertex. An index of -1 is no vertex. */
export function vertRef(mesh: LiteMesh, vert: number): number[] {
  return [vert, ...(vert < 0 ? [0, 0, 0] : vertCo(mesh, vert))]
}

/** The index now of the `i`th vertex in `refs`, or -1. */
export function findVert(mesh: LiteMesh, refs: number[], i: number): number {
  const [vert, x, y, z] = refs.slice(i * VERT_REF_SIZE, (i + 1) * VERT_REF_SIZE)
  if (vert < 0) {
    return -1
  }

  // the engine puts a deleted vertex at the origin, so there the index proves nothing
  const co = vertCo(mesh, vert)
  if ((x !== 0 || y !== 0 || z !== 0) && co[0] === x && co[1] === y && co[2] === z) {
    return vert
  }

  const verts = mesh.dumpVertCo()
  return verts.idx[nearestPoint(verts.co, new Vector3([x, y, z]))] ?? -1
}

function vertCo(mesh: LiteMesh, vert: number): number[] {
  const idx = mesh._intVecOut()
  mesh.wasm.setBoundIntVector(idx.vec as never, [vert])
  const co = mesh._floatVecOut()
  ;(mesh.mesh as unknown as {gatherVertCos(idx: unknown, co: unknown): void}).gatherVertCos(idx.vec, co.vec)
  return Array.from(co.read())
}

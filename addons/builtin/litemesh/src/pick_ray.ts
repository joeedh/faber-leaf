import {Matrix4, Vector3, Vector4} from '../../../../scripts/path.ux/scripts/pathux'

/** The parts of the view that a pick ray is built from. */
interface PickView3D {
  activeCamera: {rendermat: Matrix4}
  unproject(p: Vector4, mat: Matrix4): void
}

/** Unproject a screen point (local mouse coords) to an object-local pick ray. */
export function localRay(
  view3d: PickView3D,
  obmatrix: Matrix4,
  lx: number,
  ly: number
): {origin: Vector3; dir: Vector3} {
  // clip→local = (rendermat∘obmat)^-1 (multiply applies its argument first).
  const imat = new Matrix4(view3d.activeCamera.rendermat)
  imat.multiply(obmatrix)
  imat.invert()
  const d = 0.9999
  const p1 = new Vector4([lx, ly, -d, 1.0])
  view3d.unproject(p1, imat)
  const origin = new Vector3(p1)
  const p2 = new Vector4([lx, ly, d, 1.0])
  view3d.unproject(p2, imat)
  const dir = new Vector3(p2).sub(origin)
  return {origin, dir}
}

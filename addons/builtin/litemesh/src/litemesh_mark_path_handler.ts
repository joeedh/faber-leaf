import {GestureStart, Matrix4, ToolHandler, Vector3} from '../../../../scripts/path.ux/scripts/pathux'
import type {ViewContext} from '../../../../scripts/core/context'
import type {View3D} from '../../../../scripts/editors/view3d/view3d'
import type {LiteMesh} from './litemesh'
import type {MarkEdgePathBaseOp} from './litemesh_ops'
import {localRay} from './pick_ray'

/** Snap radius (px) for connecting the path to an existing feature vertex, and
 * the segment count of the snap-indicator ring drawn at the cursor. */
const SNAP_PX = 10
const RING_SEG = 16

/**
 * The gesture of the interactive seam / sharp ops. Each click extends the chain
 * and marks the new segment, with a hover preview of the next one. Enter or
 * right-click finishes; Esc cancels. The endpoint snaps to an existing feature
 * vertex of the same kind within {@link SNAP_PX}, with a ring at the cursor while
 * a snap is active.
 */
export class MarkEdgePathHandler extends ToolHandler<MarkEdgePathBaseOp, ViewContext> {
  /** The vert at the end of the chain. */
  private _last = -1
  /** Cached world-space endpoint pairs for the committed segments (so a
   * mousemove redraw doesn't recompute every path). */
  private _committed: [Vector3, Vector3][] = []
  private _hoverLines: [Vector3, Vector3][] = []
  /** Snap-indicator ring (world-space line pairs), non-empty while snapping. */
  private _snapRing: [Vector3, Vector3][] = []
  /** Cached feature-vert indices + object-local coords for snapping, refreshed on
   * start and after each click (when new edges may have been flagged). */
  private _featIdx: number[] = []
  private _featCo: number[] = []

  start(ctx: ViewContext, how?: GestureStart) {
    if (this.ended) {
      return
    }
    super.start(ctx, how)
    this._refreshFeatureCache()
  }

  /** The mesh's own overlay shows the marked edges, so the preview goes either way. */
  end(cancelled = false): void {
    this.ctx?.view3d.resetDrawLines()
    super.end(cancelled)
  }

  private _refreshFeatureCache(): void {
    const mesh = this.op._getMesh(this.ctx!)
    const {idx, co} = mesh ? mesh.featureVerts(this.op._kind()) : {idx: [], co: []}
    this._featIdx = idx
    this._featCo = co
  }

  /** edgePathCoords (object-local) → world-space endpoint pairs for drawing. */
  private _segmentLines(mesh: LiteMesh, obmatrix: Matrix4, a: number, b: number): [Vector3, Vector3][] {
    const c = mesh.edgePathCoords(a, b)
    const pts: Vector3[] = []
    for (let i = 0; i + 2 < c.length; i += 3) {
      const v = new Vector3([c[i], c[i + 1], c[i + 2]])
      v.multVecMatrix(obmatrix)
      pts.push(v)
    }
    const lines: [Vector3, Vector3][] = []
    for (let i = 0; i + 1 < pts.length; i++) {
      lines.push([pts[i], pts[i + 1]])
    }
    return lines
  }

  /** Project the cached feature verts to screen; if one lands within SNAP_PX of
   * the cursor, return its index + world position (object-space already applied).
   * Returns vert -1 when nothing snaps. */
  private _snapVert(view3d: View3D, obmatrix: Matrix4, mx: number, my: number): {vert: number; world?: Vector3} {
    let best = -1
    let bestD = SNAP_PX
    let bestWorld: Vector3 | undefined
    const tmp = new Vector3()
    for (let i = 0; i < this._featIdx.length; i++) {
      tmp[0] = this._featCo[i * 3]
      tmp[1] = this._featCo[i * 3 + 1]
      tmp[2] = this._featCo[i * 3 + 2]
      tmp.multVecMatrix(obmatrix)
      const world = new Vector3(tmp)
      const w = view3d.project(tmp) // tmp now holds pixel x/y
      if (w <= 0) continue // behind the camera
      const d = Math.hypot(tmp[0] - mx, tmp[1] - my)
      if (d < bestD) {
        bestD = d
        best = this._featIdx[i]
        bestWorld = world
      }
    }
    return {vert: best, world: bestWorld}
  }

  /** Billboarded SNAP_PX-radius ring (view-plane) at `world`, as line pairs. */
  private _snapRingLines(view3d: View3D, world: Vector3, mx: number, my: number): [Vector3, Vector3][] {
    const cam = view3d.activeCamera
    const dir0 = new Vector3(view3d.getViewVec(mx, my))
    const right = new Vector3(view3d.getViewVec(mx + SNAP_PX, my)).sub(dir0)
    const up = new Vector3(view3d.getViewVec(mx, my + SNAP_PX)).sub(dir0)
    const dist = Math.hypot(world[0] - cam.pos[0], world[1] - cam.pos[1], world[2] - cam.pos[2])
    right.mulScalar(dist)
    up.mulScalar(dist)
    const pts: Vector3[] = []
    for (let k = 0; k < RING_SEG; k++) {
      const a = (2 * Math.PI * k) / RING_SEG
      const c = Math.cos(a)
      const s = Math.sin(a)
      pts.push(
        new Vector3([
          world[0] + c * right[0] + s * up[0],
          world[1] + c * right[1] + s * up[1],
          world[2] + c * right[2] + s * up[2],
        ])
      )
    }
    const lines: [Vector3, Vector3][] = []
    for (let k = 0; k < RING_SEG; k++) lines.push([pts[k], pts[(k + 1) % RING_SEG]])
    return lines
  }

  /** Ray-pick the vert under the cursor, then snap to a nearby feature vert if
   * one is within SNAP_PX. Returns the resolved vert plus the snap ring (empty if
   * no snap). */
  private _pick(e: PointerEvent): {vert: number; ring: [Vector3, Vector3][]} {
    const {view3d, object} = this.ctx!
    const mesh = this.op._getMesh(this.ctx!)
    if (!object || !mesh) {
      return {vert: -1, ring: []}
    }

    const m = view3d.getLocalMouse(e.x, e.y)
    const obmatrix = object.outputs.matrix.getValue()
    const snap = this._snapVert(view3d, obmatrix, m[0], m[1])
    if (snap.vert >= 0 && snap.world) {
      return {vert: snap.vert, ring: this._snapRingLines(view3d, snap.world, m[0], m[1])}
    }

    const {origin, dir} = localRay(view3d, obmatrix, m[0], m[1])
    return {vert: mesh.pickVert(origin, dir), ring: []}
  }

  /** World-space lines from the end of the chain to `v`. */
  private _linesTo(v: number): [Vector3, Vector3][] {
    const {object} = this.ctx!
    const mesh = this.op._getMesh(this.ctx!)

    if (!object || !mesh || this._last < 0 || v < 0 || v === this._last) {
      return []
    }
    return this._segmentLines(mesh, object.outputs.matrix.getValue(), this._last, v)
  }

  private _redraw(): void {
    const {view3d} = this.ctx!
    view3d.resetDrawLines()
    for (const [a, b] of this._committed) {
      view3d.makeDrawLine(a, b, this.op.committedColor())
    }
    for (const [a, b] of this._hoverLines) {
      view3d.makeDrawLine(a, b, this.op.hoverColor())
    }
    for (const [a, b] of this._snapRing) {
      view3d.makeDrawLine(a, b, [1.0, 1.0, 1.0, 1.0])
    }
    window.redraw_viewport?.()
  }

  on_pointermove(e: PointerEvent): void {
    const {vert, ring} = this._pick(e)
    this._snapRing = ring
    this._hoverLines = this._linesTo(vert)
    this._redraw()
  }

  on_pointerdown(e: PointerEvent): void {
    if (e.button === 2) {
      this.end()
      return
    }
    if (e.button !== 0) {
      return
    }

    const {vert} = this._pick(e)
    const mesh = this.op._getMesh(this.ctx!)
    if (!mesh || vert < 0 || vert === this._last) {
      return
    }

    this._committed.push(...this._linesTo(vert))
    this.op.addVert(mesh, vert)
    if (this._last >= 0) {
      this.apply()
    }
    this._last = vert

    this._hoverLines = []
    this._snapRing = []
    this._refreshFeatureCache() // new feature verts are now snap targets
    this._redraw()
  }
}

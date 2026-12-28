/**
 * The gestures of the ops in `litemesh_modeling_ops.ts`. A handler turns the
 * pointer into its op's inputs and applies it; the op does the picking, the
 * edit and the undo.
 */
import {GestureStart, Matrix4, ToolOpAny, Vector2, Vector3, Vector4} from '../../../../scripts/path.ux/scripts/pathux'
import type {ViewContext} from '../../../../scripts/core/context'
import {SelToolModes} from '../../../../scripts/core/select_types'
import {View3DHandler} from '../../../../scripts/editors/view3d/view3d_ops_base'
import type {
  LiteMeshAssignMaterialPolyGroupOp,
  LiteMeshInsetOp,
  LiteMeshLoopCutOp,
  SelectBoxLiteMeshOp,
  SelectCircleLiteMeshOp,
  SelectNearestLiteMeshOp,
  SelectPathLiteMeshOp,
} from './litemesh_modeling_ops'
import {localRay} from './pick_ray'

const PREVIEW_COLOR = new Vector4([1.0, 0.9, 0.2, 1.0])

/** The base of the gestures that draw over the view. */
abstract class OverdrawHandler<Op extends ToolOpAny> extends View3DHandler<Op> {
  end(cancelled = false): void {
    this.ctx?.view3d.overdraw?.clear()
    super.end(cancelled)
  }
}

/** Drags the rectangle of a box select. Shift deselects. */
export class SelectBoxHandler extends OverdrawHandler<SelectBoxLiteMeshOp> {
  mdown = false

  on_pointerdown(e: PointerEvent): void {
    if (e.button === 2) {
      this.end(true)
      return
    }

    this.inputs.mode.setValue(e.shiftKey ? SelToolModes.SUB : SelToolModes.ADD)

    const m = this.ctx!.view3d.getLocalMouse(e.x, e.y)
    this.inputs.x1.setValue(m[0])
    this.inputs.y1.setValue(m[1])
    this.inputs.x2.setValue(m[0])
    this.inputs.y2.setValue(m[1])
    this.mdown = true
  }

  on_pointermove(e: PointerEvent): void {
    if (!this.mdown) {
      return
    }

    const m = this.ctx!.view3d.getLocalMouse(e.x, e.y)
    this.inputs.x2.setValue(m[0])
    this.inputs.y2.setValue(m[1])
    this._drawRect()
  }

  on_pointerup(_e: PointerEvent): void {
    if (this.mdown) {
      this.apply()
    }
    this.end()
  }

  on_keydown(e: KeyboardEvent): void {
    if (e.code === 'Escape') {
      this.end(true)
    }
  }

  private _drawRect(): void {
    const overdraw = this.ctx!.view3d.overdraw
    if (!overdraw) {
      return
    }

    const ax = this.inputs.x1.getValue()
    const ay = this.inputs.y1.getValue()
    const bx = this.inputs.x2.getValue()
    const by = this.inputs.y2.getValue()

    overdraw.clear()
    overdraw.line([ax, ay], [bx, ay], 'white')
    overdraw.line([bx, ay], [bx, by], 'white')
    overdraw.line([bx, by], [ax, by], 'white')
    overdraw.line([ax, by], [ax, ay], 'white')
  }
}

/** Paints a selection with a circle while the button is held. Shift deselects. */
export class SelectCircleHandler extends OverdrawHandler<SelectCircleLiteMeshOp> {
  mdown = false

  start(ctx: ViewContext, how?: GestureStart) {
    if (this.ended) {
      return
    }

    const radius = (ctx.toolmode as unknown as {selectRadius?: number} | undefined)?.selectRadius
    if (radius) {
      this.inputs.radius.setValue(radius)
    }
    super.start(ctx, how)
  }

  private _stamp(e: PointerEvent): void {
    const {view3d, object} = this.ctx!
    const mesh = this.op._getMesh(this.ctx!)
    if (!object || !mesh) {
      return
    }

    const cone = mesh.pickCone(view3d, object, new Vector2(view3d.getLocalMouse(e.x, e.y)), 1)
    this.op.addStamp(cone, this.op._domains(this.ctx!), e.shiftKey ? 0 : 1)
    this.apply()
  }

  private _drawCircle(e: PointerEvent): void {
    const {view3d} = this.ctx!
    const m = view3d.getLocalMouse(e.x, e.y)
    view3d.overdraw?.clear()
    view3d.overdraw?.circle([m[0], m[1]], this.inputs.radius.getValue(), 'white')
  }

  on_pointerdown(e: PointerEvent): void {
    if (e.button === 2) {
      this.end()
      return
    }
    this.mdown = true
    this._stamp(e)
  }

  on_pointermove(e: PointerEvent): void {
    if (this.mdown) {
      this._stamp(e)
    }
    this._drawCircle(e)
  }

  on_pointerup(_e: PointerEvent): void {
    this.mdown = false
  }

  on_keydown(e: KeyboardEvent): void {
    if (e.code === 'Enter' || e.code === 'NumpadEnter') {
      this.end()
    } else if (e.code === 'Escape') {
      this.end(true)
    }
  }
}

/** Waits for a click on the mesh, and runs the op there. The right button cancels. */
abstract class ClickHandler<Op extends ToolOpAny> extends View3DHandler<Op> {
  on_pointerdown(e: PointerEvent): void {
    const ctx = this.ctx!
    if (e.button === 2) {
      this.end(true)
      return
    }
    if (e.button !== 0 || !ctx.object) {
      return
    }

    const m = ctx.view3d.getLocalMouse(e.x, e.y)
    this.setInputs(m[0], m[1], e)
    this.apply()
    this.end()
  }

  protected abstract setInputs(x: number, y: number, e: PointerEvent): void
}

/** Shift toggles the element instead of replacing the selection with it. */
export class SelectNearestHandler extends ClickHandler<SelectNearestLiteMeshOp> {
  protected setInputs(x: number, y: number, e: PointerEvent): void {
    this.inputs.toggle.setValue(e.shiftKey)
    this.inputs.x.setValue(x)
    this.inputs.y.setValue(y)
    this.inputs.useXY.setValue(true)
  }
}

export class AssignMaterialPolyGroupHandler extends ClickHandler<LiteMeshAssignMaterialPolyGroupOp> {
  protected setInputs(x: number, y: number): void {
    this.inputs.x.setValue(x)
    this.inputs.y.setValue(y)
  }
}

/** Each click extends the path to the vertex under it. Shift deselects that stretch. */
export class SelectPathHandler extends View3DHandler<SelectPathLiteMeshOp> {
  on_pointerdown(e: PointerEvent): void {
    if (e.button === 2) {
      this.end()
      return
    }

    const {view3d, object} = this.ctx!
    const mesh = this.op._getMesh(this.ctx!)
    if (e.button !== 0 || !object || !mesh) {
      return
    }

    const m = view3d.getLocalMouse(e.x, e.y)
    const {origin, dir} = localRay(view3d, object.outputs.matrix.getValue(), m[0], m[1])
    const vert = mesh.pickVert(origin, dir)
    if (vert < 0) {
      return
    }

    this.op.addClick(vert, e.shiftKey ? 0 : 1)
    this.apply()
  }
}

/** Previews the ring under the cursor, and cuts it on a click. */
export class LoopCutHandler extends View3DHandler<LiteMeshLoopCutOp> {
  private _previewSeed = -1

  on_pointermove(e: PointerEvent): void {
    const {view3d, object} = this.ctx!
    const mesh = this.op._getMesh(this.ctx!)
    if (!object || !mesh) {
      return
    }

    const m = view3d.getLocalMouse(e.x, e.y)
    const seed = mesh.pickEdge(view3d, object, m[0], m[1])
    if (seed === this._previewSeed) {
      return
    }

    this._previewSeed = seed
    this.resetDrawLines()

    const matrix = object.outputs.matrix.getValue()
    const c = seed < 0 ? [] : mesh.loopCutPreviewCoords(seed)
    for (let i = 0; i + 5 < c.length; i += 6) {
      const a = new Vector3([c[i], c[i + 1], c[i + 2]])
      const b = new Vector3([c[i + 3], c[i + 4], c[i + 5]])
      a.multVecMatrix(matrix)
      b.multVecMatrix(matrix)
      this.addDrawLine(a, b, PREVIEW_COLOR)
    }
    window.redraw_viewport()
  }

  on_pointerdown(e: PointerEvent): void {
    if (e.button === 2) {
      this.end(true)
      return
    }
    if (e.button !== 0) {
      return
    }

    const {view3d, object} = this.ctx!
    if (!object || !this.op._getMesh(this.ctx!)) {
      this.end(true)
      return
    }

    const m = view3d.getLocalMouse(e.x, e.y)
    const {origin, dir} = localRay(view3d, object.outputs.matrix.getValue(), m[0], m[1])
    this.inputs.origin.setValue(origin)
    this.inputs.dir.setValue(dir)

    this.apply()
    this.end(!this.op.didCut)
  }

  on_keydown(e: KeyboardEvent): void {
    if (e.code === 'Escape') {
      this.end(true)
    }
  }
}

/** Drags the width of an inset or a bevel from the horizontal motion. A click keeps it. */
export class WidthDragHandler extends View3DHandler<LiteMeshInsetOp> {
  private _startX?: number
  private _scale = 0.01

  start(ctx: ViewContext, how?: GestureStart) {
    if (this.ended) {
      return
    }
    if (!this.op._getMesh(ctx)) {
      this.end(true)
      return
    }

    this._scale = this._computeScale(ctx)
    super.start(ctx, how)
    this.apply()
  }

  /** object-local units per screen pixel near the region (drag → width map). */
  private _computeScale(ctx: ViewContext): number {
    const {view3d, object} = ctx
    if (!object) {
      return 0.01
    }

    const imat = new Matrix4(object.outputs.matrix.getValue())
    imat.multiply(view3d.activeCamera.rendermat)
    imat.invert()

    const p1 = new Vector4([0, 0, 0.5, 1.0])
    view3d.unproject(p1, imat)
    const p2 = new Vector4([100, 0, 0.5, 1.0])
    view3d.unproject(p2, imat)
    return new Vector3(p1).vectorDistance(new Vector3(p2)) / 100
  }

  on_pointermove(e: PointerEvent): void {
    const m = this.ctx!.view3d.getLocalMouse(e.x, e.y)
    if (this._startX === undefined) {
      this._startX = m[0]
      return
    }

    this.inputs.width.setValue((m[0] - this._startX) * this._scale)
    this.apply()
  }

  on_pointerdown(e: PointerEvent): void {
    if (e.button === 2) {
      this.end(true)
    } else if (e.button === 0) {
      this.end()
    }
  }
}

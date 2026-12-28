/**
 * Box-modeling tools for sculptcore LiteMeshes (Milestone 0 of
 * documentation/plans/boxModelingTools.md): the selection tools.
 *
 * Every op is a thin interaction shell — all the geometry (pick, region query,
 * shortest path) and the `select` attribute writes happen in C++ through the
 * shared MeshLog, so selection rides undo/redo on the same per-step element swap
 * as positions (the draft's "selection is undoable"). The undo plumbing mirrors
 * `ReorderLocalityOp` (`litemesh_ops.ts`): `undoPre` empty, `exec` runs the C++
 * select against the shared MeshLog and captures `lastStepId()`, `undo`/`redo`
 * route through `MeshLog.undo/redo`, `calcUndoMem` reports `stepMemSize`. The
 * gestures are in `litemesh_modeling_handlers.ts`.
 *
 * Selection is NOT reset between tools. Box/circle select: no-shift selects,
 * shift deselects; click select follows Blender (plain click replaces, shift
 * toggles). Which element domains a tool writes is the toolmode's selection
 * mode (vertex/edge/face bitmask), mapped to the C++ domain codes 0 = vertex,
 * 1 = edge, 2 = face.
 */
import {
  EnumProperty,
  FloatArrayProperty,
  FloatProperty,
  BoolProperty,
  IntProperty,
  ListProperty,
  Mat4Property,
  PropertySlots,
  ToolDef,
  ToolMacro,
  ToolOp,
  Vec3Property,
  Vector2,
  Vector3,
  Matrix4,
} from '../../../../scripts/path.ux/scripts/pathux'
import type {ViewContext, ToolContext} from '../../../../scripts/core/context'
import type {SceneObject} from '../../../../scripts/sceneobject/sceneobject'
import type {View3D} from '../../../../scripts/editors/view3d/view3d'
import {SelMask, SelToolModes} from '../../../../scripts/core/select_types'
import {SculptPaintOp} from './sculptcore_ops'
import {TranslateOp} from '../../../../scripts/editors/view3d/transform/transform_ops'
import {LiteMesh, IMeshLogSelect, type PickCone} from './litemesh'
import {
  ClickHandler,
  LoopCutHandler,
  SelectBoxHandler,
  SelectCircleHandler,
  SelectNearestHandler,
  SelectPathHandler,
  WidthDragHandler,
} from './litemesh_modeling_handlers'
import {LiteMeshOp} from './litemesh_ops'
import {localRay} from './pick_ray'
import {
  elementPickInputs,
  findVert,
  pickedElement,
  pickElement,
  VERT_REF_SIZE,
  vertRef,
  type ElementPickSlots,
} from './element_pick'
import {Icons} from '../../../../scripts/editors/icon_enum.js'
import {FeatureFlags} from '@framework/api'

/** Map a SelMask bitmask (VERTEX=1/EDGE=2/FACE=4) to the C++ domain codes
 * (0/1/2). Defaults to vertex when nothing is set. */
export function selMaskToDomains(mask: number): number[] {
  const ds: number[] = []
  if (mask & SelMask.VERTEX) ds.push(0)
  if (mask & SelMask.EDGE) ds.push(1)
  if (mask & SelMask.FACE) ds.push(2)
  return ds.length ? ds : [0]
}

const domainMask = (domains: number[]) => domains.reduce((bits, domain) => bits | (1 << domain), 0)
const maskDomains = (mask: number) => [0, 1, 2].filter((domain) => mask & (1 << domain))

/** The box-modeling fields the toolmode exposes that the ops read. */
interface IBoxModelToolMode {
  boxModelSelMode?: number
}

/** The view fields the picking ops read, which a headless context lacks. */
interface PickCtx {
  view3d?: View3D
  object?: SceneObject
}

/**
 * Shared base for the undoable selection ops. The actual selection happens in
 * `exec`, in one MeshLog step; undo/redo defer to MeshLog, so redo never re-runs
 * it. An op that opened no step leaves the log alone, which holds other ops' steps.
 */
export abstract class LiteMeshSelectOpBase<
  Inputs extends PropertySlots = {},
  Outputs extends PropertySlots = {},
> extends LiteMeshOp<Inputs, Outputs> {
  /** MeshLog step id owned by this op (-1 = none); keys calcUndoMem/onUndoDestroy. */
  _logStepId = -1

  _getMesh(ctx: ToolContext): LiteMesh | undefined {
    const data = ctx.scene?.objects?.active?.data
    return data instanceof LiteMesh ? data : undefined
  }

  /** The shared C++ MeshLog, cast to its box-modeling selection surface. */
  _log(): IMeshLogSelect {
    return SculptPaintOp.ensureMeshLog() as unknown as IMeshLogSelect
  }

  /** Domains (0/1/2) the active toolmode selection mode covers. */
  _domains(ctx: ToolContext): number[] {
    const mode = (ctx.toolmode as unknown as IBoxModelToolMode | undefined)?.boxModelSelMode
    return selMaskToDomains(mode ?? SelMask.VERTEX)
  }

  /** Push the new active elements into the LiteMesh overlay + redraw. */
  _refreshOverlay(mesh: LiteMesh, log: IMeshLogSelect): void {
    mesh.markSelectionDirty(log.activeVert(), log.activeEdge(), log.activeFace())
    window.redraw_viewport()
  }

  undoPre(_ctx: ToolContext): void {}

  calcUndoMem(_ctx: ToolContext): number {
    const log = SculptPaintOp.meshLog
    return log && this._logStepId >= 0 ? log.stepMemSize(this._logStepId) : 0
  }

  onUndoDestroy(): void {
    const log = SculptPaintOp.meshLog
    if (log && this._logStepId >= 0) {
      log.freeStep(this._logStepId)
      this._logStepId = -1
    }
  }

  undo(ctx: ToolContext): void {
    const mesh = this._getMesh(ctx)
    const log = SculptPaintOp.meshLog
    if (mesh && log && this._logStepId >= 0) {
      log.undo(mesh.mesh, mesh.spatial)
      this._refreshOverlay(mesh, log as unknown as IMeshLogSelect)
    }
  }

  redo(ctx: ToolContext): void {
    const mesh = this._getMesh(ctx)
    const log = SculptPaintOp.meshLog
    if (mesh && log && this._logStepId >= 0) {
      log.redo(mesh.mesh, mesh.spatial)
      this._refreshOverlay(mesh, log as unknown as IMeshLogSelect)
    }
  }
}

/**
 * Select all / none / auto (auto = all-if-nothing-selected, else none). Operates
 * on every element domain regardless of the current selection mode, so A /
 * Alt+A never leave stale selection in a disabled domain.
 */
export class SelectAllLiteMeshOp extends LiteMeshSelectOpBase<{mode: EnumProperty}> {
  static tooldef() {
    return {
      toolpath: 'litemesh.select_all',
      uiname  : 'Select All',
      icon    : Icons.TOGGLE_SEL_ALL,
      inputs: {
        // ALL select everything, NONE clear, AUTO toggle by current count.
        mode: new EnumProperty(2, {enum: {ALL: 0, NONE: 1, AUTO: 2}}),
      },
    }
  }

  exec(ctx: ToolContext) {
    const mesh = this._getMesh(ctx)
    if (!mesh) {
      return
    }
    const log = this._log()
    const domains = [0, 1, 2] // all domains, not just the active selection mode
    let mode = this.inputs.mode.getValue()
    if (mode === 2) {
      // auto: select-all unless something is already selected in any domain.
      let any = 0
      for (const d of domains) {
        any += (mesh.mesh as unknown as {selectedCount(d: number): number}).selectedCount(d)
      }
      mode = any > 0 ? 1 : 0
    }
    const state = mode === 0 ? 1 : 0

    log.selectionBeginStep()
    for (const d of domains) {
      log.selectAllElems(mesh.mesh, d, state)
    }
    log.selectionEndStep()
    this._logStepId = log.lastStepId()
    this._refreshOverlay(mesh, log)
  }
}

/**
 * Box select: select (or, in SUB mode, deselect) the elements inside a screen
 * rectangle across the current selection-mode domains.
 */
export class SelectBoxLiteMeshOp extends LiteMeshSelectOpBase<{
  mode: EnumProperty
  frustum: FloatArrayProperty
  domains: IntProperty
}> {
  static tooldef() {
    return {
      toolpath: 'litemesh.select_box',
      uiname  : 'Box Select',
      icon    : Icons.SELECT_BOX,
      modal   : SelectBoxHandler,
      inputs: {
        mode   : new EnumProperty(SelToolModes.ADD, {enum: SelToolModes}).private(),
        // What the rectangle covers, as the eight corners of a frustum in the object's space.
        frustum: new FloatArrayProperty().private(),
        // A mask of `1 << domain`.
        domains: new IntProperty(0).private(),
      },
    }
  }

  /** Takes the rectangle between two points in local mouse coords. */
  setRect(ctx: ToolContext, a: Vector2, b: Vector2): void {
    const mesh = this._getMesh(ctx)
    const {view3d, object} = ctx as unknown as PickCtx
    if (!mesh || !view3d || !object) {
      return
    }

    const min = new Vector2([Math.min(a[0], b[0]), Math.min(a[1], b[1])])
    const max = new Vector2([Math.max(a[0], b[0]), Math.max(a[1], b[1])])
    const corners = mesh.rectCorners(view3d, object, min, max)
    this.inputs.frustum.setValue(corners.flatMap(([x, y, z]) => [x, y, z]))
    this.inputs.domains.setValue(domainMask(this._domains(ctx)))
  }

  exec(ctx: ToolContext) {
    const mesh = this._getMesh(ctx)
    const {mode, frustum, domains} = this.getInputs()
    if (!mesh || frustum.length === 0) {
      return
    }

    const corners: Vector3[] = []
    for (let i = 0; i < frustum.length; i += 3) {
      corners.push(new Vector3(frustum.slice(i, i + 3)))
    }

    const log = this._log()
    log.selectionBeginStep()
    for (const domain of maskDomains(domains)) {
      mesh.selectFrustum(corners, domain, mode === SelToolModes.SUB ? 0 : 1, log)
    }
    log.selectionEndStep()
    this._logStepId = log.lastStepId()
    this._refreshOverlay(mesh, log)
  }
}

/**
 * Base for the selections that a gesture builds up edit by edit. They share one
 * MeshLog step, held open from the first edit until the gesture ends.
 */
export abstract class LiteMeshSelectStrokeOpBase<Inputs extends PropertySlots> extends LiteMeshSelectOpBase<Inputs> {
  private _applied = 0
  private _inStep = false

  /** How many edits the inputs hold. They are inputs so that a saved op can redo. */
  protected abstract _editCount(): number
  protected abstract _applyEdit(mesh: LiteMesh, log: IMeshLogSelect, i: number): void

  undoPre(_ctx: ToolContext): void {
    this._applied = 0
  }

  /** Applies the edits added since the last run. */
  reexec(ctx: ToolContext): void {
    const mesh = this._getMesh(ctx)
    const count = this._editCount()
    if (!mesh || this._applied === count) {
      return
    }

    const log = this._log()
    if (!this._inStep) {
      log.selectionBeginStep()
      this._inStep = true
    }
    for (; this._applied < count; this._applied++) {
      this._applyEdit(mesh, log, this._applied)
    }
    this._refreshOverlay(mesh, log)
  }

  exec(ctx: ToolContext) {
    this._applied = 0
    this.reexec(ctx)
    this._closeStep()
  }

  /** The step has to be closed before a cancelled gesture's undo. */
  finish(_ctx: ToolContext, _cancelled: boolean): void {
    this._closeStep()
  }

  private _closeStep(): void {
    if (this._inStep) {
      const log = this._log()
      log.selectionEndStep()
      this._inStep = false
      this._logStepId = log.lastStepId()
    }
  }
}

/** Numbers per stamp of a circle select: the cone's origin, ray and two radii,
 * the domains as a mask of `1 << domain`, and the state. */
const STAMP_SIZE = 10

/**
 * Circle/brush select: a drag with a circular brush selects (or deselects) the
 * elements under it. The C++ side snapshots each element only on first touch.
 */
export class SelectCircleLiteMeshOp extends LiteMeshSelectStrokeOpBase<{
  radius: FloatProperty
  stamps: FloatArrayProperty
}> {
  static tooldef() {
    return {
      toolpath: 'litemesh.select_circle',
      uiname  : 'Circle Select',
      icon    : Icons.CIRCLE_SEL,
      modal   : SelectCircleHandler,
      inputs: {
        radius: new FloatProperty(25, {range: [1, 500], base: 'none', display: 'none'}).saveLastValue(),
        // The cones are for a radius of one pixel, so that `radius` can still be edited.
        stamps: new FloatArrayProperty().private(),
      },
    }
  }

  /** Adds a selection of what `cone` touches, which is the pick cone of a one pixel radius. */
  addStamp({origin, ray, radius1, radius2}: PickCone, domains: number[], state: number): void {
    const mask = domainMask(domains)
    const {stamps} = this.inputs
    for (const n of [origin[0], origin[1], origin[2], ray[0], ray[1], ray[2], radius1, radius2, mask, state]) {
      stamps.push(n)
    }
  }

  protected _editCount(): number {
    return this.inputs.stamps.getValue().length / STAMP_SIZE
  }

  protected _applyEdit(mesh: LiteMesh, log: IMeshLogSelect, i: number): void {
    const stamp = this.inputs.stamps.getValue().slice(i * STAMP_SIZE, (i + 1) * STAMP_SIZE)
    const [ox, oy, oz, rx, ry, rz, radius1, radius2, mask, state] = stamp
    const radius = this.inputs.radius.getValue()
    const cone = {
      origin : new Vector3([ox, oy, oz]),
      ray    : new Vector3([rx, ry, rz]),
      radius1: radius1 * radius,
      radius2: radius2 * radius,
    }

    for (const domain of maskDomains(mask)) {
      mesh.selectCone(cone, domain, state, log)
    }
  }
}

/** The base of the selections that start from one picked element. */
abstract class LiteMeshPickOpBase<Inputs extends PropertySlots> extends LiteMeshSelectOpBase<
  Inputs & ElementPickSlots
> {
  /** Keeps the element of `domain` at a point in local mouse coords, for `exec` to use. */
  protected _pick(ctx: ToolContext, domain: number, x: number, y: number): void {
    const mesh = this._getMesh(ctx)
    const {view3d, object} = ctx as unknown as PickCtx
    if (mesh && view3d && object) {
      pickElement(mesh, view3d, object, domain, x, y, this.inputs)
    }
  }
}

/**
 * Select the single element nearest the cursor, Blender-style: a plain click
 * clears the selection (all domains) and selects the picked element; a shift
 * click toggles the picked element instead. The picked element becomes the
 * active element of its domain. The picking domain is the first one enabled in
 * the selection mode (vertex, else edge, else face); edge mode picks the hit
 * face's nearest edge. From the toolbar it waits for a click; the toolmode's
 * left-click binding instead calls `pickAt` and runs it without the gesture.
 */
export class SelectNearestLiteMeshOp extends LiteMeshPickOpBase<{
  toggle: BoolProperty
  domain: IntProperty
}> {
  static tooldef(): ToolDef {
    return {
      toolpath: 'litemesh.select_nearest',
      uiname  : 'Select',
      icon    : Icons.CURSOR_ARROW,
      modal   : SelectNearestHandler,
      inputs: {
        // Shift-click: toggle the picked element instead of replace-selecting.
        toggle: new BoolProperty(false).private(),
        domain: new IntProperty(0).private(),
        ...elementPickInputs(),
      },
    }
  }

  /** Picks the element to select, at a point in local mouse coords. */
  pickAt(ctx: ToolContext, x: number, y: number): void {
    const [domain] = this._domains(ctx)
    this.inputs.domain.setValue(domain)
    this._pick(ctx, domain, x, y)
  }

  exec(ctx: ToolContext) {
    const mesh = this._getMesh(ctx)
    if (!mesh) {
      return
    }

    const domain = this.inputs.domain.getValue()
    const idx = pickedElement(mesh, domain, this.inputs)
    if (idx < 0) {
      return
    }

    const log = this._log()
    log.selectionBeginStep()
    if (this.inputs.toggle.getValue()) {
      // Shift: toggle the picked element; it becomes active when selected.
      const cur = (mesh.mesh as unknown as {elemSelected(d: number, i: number): number}).elemSelected(domain, idx) !== 0
      log.selectOne(mesh.mesh, domain, idx, !cur)
      if (!cur) {
        log.setActiveElem(domain, idx)
      }
    } else {
      // Plain click: replace — clear every domain, then select the pick.
      for (const d of [0, 1, 2]) {
        log.selectAllElems(mesh.mesh, d, 0)
      }
      log.selectOne(mesh.mesh, domain, idx, true)
      log.setActiveElem(domain, idx)
    }
    log.selectionEndStep()
    this._logStepId = log.lastStepId()
    this._refreshOverlay(mesh, log)
  }
}

/** Shared undo for the assign-material ops: the touched faces and the slot each
 * had. Small (only the assigned faces) and restores exactly. */
type MaterialSnapshot = {faces: number[]; prior: number[]}

abstract class LiteMeshAssignMaterialOpBase<Inputs extends PropertySlots = {}> extends LiteMeshSelectOpBase<
  Inputs & {slot: IntProperty}
> {
  _matUndo: MaterialSnapshot | undefined

  /** The material slot to assign. Defaults to the properties editor's active
   * slot when the caller didn't pin one. */
  _slot(ctx: ToolContext): number {
    return this.inputs.slot.getValue()
  }

  undoPre(_ctx: ToolContext): void {
    this._matUndo = undefined
  }

  undo(ctx: ToolContext): void {
    const mesh = this._getMesh(ctx)
    if (mesh && this._matUndo) {
      mesh.restoreMaterialSnapshot(this._matUndo)
      window.redraw_viewport()
    }
  }

  /** The select base replays the MeshLog on redo, which knows nothing about the
   * material attr — that silently redid nothing. Re-apply the recorded faces
   * instead (also right for the modal pick op, whose exec() isn't the edit). */
  redo(ctx: ToolContext): void {
    const mesh = this._getMesh(ctx)
    if (mesh && this._matUndo) {
      this._matUndo = mesh.assignMaterialToFaces(this._matUndo.faces, this._slot(ctx))
      window.redraw_viewport()
    }
  }

  calcUndoMem(_ctx: ToolContext): number {
    return this._matUndo ? this._matUndo.faces.length * 8 : 0
  }
}

/**
 * Put every selected face on a material slot. Faces are gathered and handed
 * back to C++ as the same bound Vector, so the indices never cross into JS.
 */
export class LiteMeshAssignMaterialOp extends LiteMeshAssignMaterialOpBase {
  static tooldef() {
    return {
      toolpath: 'litemesh.assign_material',
      uiname  : 'Assign to Selected',
      inputs  : {slot: new IntProperty(0)},
    }
  }

  exec(ctx: ToolContext) {
    const mesh = this._getMesh(ctx)
    if (!mesh) {
      return
    }
    this._matUndo = mesh.assignMaterialToSelected(this._slot(ctx))
    // No GPU refresh: nothing reads the material attr during VBO fill yet, so
    // the assignment is authored and persisted but not previewed until the
    // renderer honours slots (step 4 of the per-face-material plan).
    window.redraw_viewport()
  }
}

/**
 * Click a face, then put every face sharing its poly group on a material slot —
 * the sculpt-mode counterpart of assign-to-selection. The click picks the group; group 0 (unpainted) assigns nothing.
 */
export class LiteMeshAssignMaterialPolyGroupOp extends LiteMeshAssignMaterialOpBase<{
  group: IntProperty
}> {
  static tooldef() {
    return {
      toolpath: 'litemesh.assign_material_polygroup',
      uiname  : 'Assign by Poly Group',
      icon    : Icons.SCULPT_POLYGROUP,
      modal   : ClickHandler,
      inputs: {
        slot : new IntProperty(0),
        group: new IntProperty(0).private(),
      },
    }
  }

  /** Picks the group, at a point in local mouse coords. */
  pickAt(ctx: ToolContext, x: number, y: number): void {
    const mesh = this._getMesh(ctx)
    const {view3d, object} = ctx as unknown as PickCtx
    if (!mesh || !view3d || !object) {
      return
    }

    const {origin, dir} = localRay(view3d, object.outputs.matrix.getValue(), x, y)
    const face = mesh.pickFace(origin, dir)
    if (face >= 0) {
      this.inputs.group.setValue(mesh.faceGroup(face))
    }
  }

  exec(ctx: ToolContext) {
    const mesh = this._getMesh(ctx)
    const group = this.inputs.group.getValue()
    if (!mesh || group === 0) {
      return
    }

    this._matUndo = mesh.assignMaterialToPolyGroup(group, this._slot(ctx))
    // No GPU refresh: nothing reads the material attr during VBO fill yet, so
    // the assignment is authored and persisted but not previewed until the
    // renderer honours slots (step 4 of the per-face-material plan).
    window.redraw_viewport()
  }
}

/**
 * Click a face and select every face sharing its poly group (the `group` int
 * face attr the polygroup brush paints). Always picks in the face domain: this
 * is driven from sculpt mode, which has no vert/edge/face selection mode of its
 * own. Group 0 means "unassigned", so clicking unpainted geometry selects
 * nothing rather than every ungrouped face on the mesh.
 */
export class SelectPolyGroupLiteMeshOp extends SelectNearestLiteMeshOp {
  static tooldef(): ToolDef {
    return {
      ...super.tooldef(),
      toolpath: 'litemesh.select_polygroup',
      uiname  : 'Select Poly Group',
      icon    : Icons.SCULPT_POLYGROUP,
    }
  }

  pickAt(ctx: ToolContext, x: number, y: number): void {
    this.inputs.domain.setValue(2)
    this._pick(ctx, 2, x, y)
  }

  exec(ctx: ToolContext) {
    const mesh = this._getMesh(ctx)
    const face = mesh ? pickedElement(mesh, 2, this.inputs) : -1
    const group = mesh && face >= 0 ? mesh.faceGroup(face) : 0
    if (!mesh || group === 0) {
      return
    }

    const log = this._log()
    log.selectionBeginStep()
    for (const d of [0, 1, 2]) {
      log.selectAllElems(mesh.mesh, d, 0)
    }
    const n = mesh.selectPolyGroup(log, group)
    log.setActiveElem(2, face)
    log.selectionEndStep()
    this._logStepId = log.lastStepId()

    if (n > 0) {
      this._refreshOverlay(mesh, log)
    }
  }
}

/** Select-similar criteria. Values MUST match Mesh::SimilarCriterion (mesh.h);
 * the value range implies the domain (0-5 face, 6-9 edge, 10-12 vert). */
export const SimilarCriteria = {
  FACE_MATERIAL : 0,
  FACE_GROUP    : 1,
  FACE_AREA     : 2,
  FACE_NORMAL   : 3,
  FACE_COPLANAR : 4,
  FACE_SIDES    : 5,
  EDGE_LENGTH   : 6,
  EDGE_DIRECTION: 7,
  EDGE_FACES    : 8,
  EDGE_DIHEDRAL : 9,
  VERT_NORMAL   : 10,
  VERT_EDGES    : 11,
  VERT_FACES    : 12,
}

/** Domain (0 vert / 1 edge / 2 face) a criterion operates in. */
export function similarCriterionDomain(criterion: number): number {
  if (criterion <= SimilarCriteria.FACE_SIDES) {
    return 2
  }
  if (criterion <= SimilarCriteria.EDGE_DIHEDRAL) {
    return 1
  }
  return 0
}

/**
 * Select every element similar to the active element under a criterion (Blender's
 * "select similar to active"). Non-modal: seeded from the MeshLog active vert /
 * edge / face for the criterion's domain, so the shift-G menu runs it with no
 * extra click. `extend` (default) grows the current selection; off replaces it.
 * The bulk gather + `select` writes live in C++ (Mesh::selectSimilar), so this
 * rides the same undoable MeshLog step as every other selection op.
 */
export class SelectSimilarLiteMeshOp extends LiteMeshSelectOpBase<{
  type: EnumProperty
  threshold: FloatProperty
  extend: BoolProperty
}> {
  static tooldef() {
    return {
      toolpath: 'litemesh.select_similar',
      uiname  : 'Select Similar',
      icon    : Icons.SELECT_INVERSE,
      inputs: {
        type     : new EnumProperty(SimilarCriteria.FACE_MATERIAL, {enum: SimilarCriteria}),
        // Fraction for AREA/LENGTH, radians for NORMAL/DIRECTION/DIHEDRAL/COPLANAR,
        // ignored for the exact-match integer criteria.
        threshold: new FloatProperty(0.1, {base: 'none', display: 'none', range: [0, Math.PI], step: 0.05}),
        extend   : new BoolProperty(true),
      },
    }
  }

  exec(ctx: ToolContext) {
    const mesh = this._getMesh(ctx)
    if (!mesh) {
      return
    }
    const criterion = this.inputs.type.getValue() as number
    const threshold = this.inputs.threshold.getValue()
    const domain = similarCriterionDomain(criterion)

    const log = this._log()
    const seed = domain === 2 ? log.activeFace() : domain === 1 ? log.activeEdge() : log.activeVert()
    if (seed < 0) {
      return // nothing active in this domain to be similar to
    }

    log.selectionBeginStep()
    if (!this.inputs.extend.getValue()) {
      for (const d of [0, 1, 2]) {
        log.selectAllElems(mesh.mesh, d, 0)
      }
    }
    const n = mesh.selectSimilar(log, criterion, seed, threshold, domain)
    log.setActiveElem(domain, seed)
    log.selectionEndStep()
    this._logStepId = log.lastStepId()

    if (n === 0) {
      return
    }
    this._refreshOverlay(mesh, log)
  }
}

/**
 * Click a face, then extrude every face sharing its poly group as one region and
 * grab it — the sculpt-mode way to pull a painted group out. A macro so the
 * pick, the extrude and the grab collapse into one undo step.
 */
export class LiteMeshExtrudePolyGroupOp extends ToolOp {
  static tooldef() {
    return {
      toolpath: 'litemesh.extrude_polygroup',
      uiname  : 'Extrude Poly Group',
      icon    : Icons.EXTRUDE,
      inputs  : {},
    }
  }

  static invoke(_ctx: ViewContext, _args: Record<string, unknown>): ToolOp {
    // Pick first, then extrude + grab — the same macro extrude_region builds for
    // transform=1, with the poly-group pick prepended.
    const select = new SelectPolyGroupLiteMeshOp() as unknown as ToolOp
    const extrude = new LiteMeshExtrudeRegionOp() as unknown as ToolOp

    return makeTransformMacro(extrude, true, select) as unknown as ToolOp
  }
}

/**
 * Loop select seeded at the edge under the cursor (the toolmode's ctrl-click):
 * edge mode selects the edge LOOP (end-to-end chain), ctrl-shift the edge RING
 * (the parallel edges a face loop crosses — "face loop edge select"), and face
 * mode the face loop. Selecting an already fully-selected loop deselects it
 * (loop toggle). Non-modal; the caller passes the click position to `pickAt`.
 */
export class SelectLoopLiteMeshOp extends LiteMeshPickOpBase<{
  mode: EnumProperty
  kind: IntProperty
}> {
  static tooldef() {
    return {
      toolpath: 'litemesh.select_loop',
      uiname  : 'Select Loop',
      icon    : Icons.SELECT_PATH,
      inputs: {
        mode: new EnumProperty(SelToolModes.ADD, {enum: SelToolModes}).private(),
        // 0 = edge loop, 1 = edge ring, 2 = face loop.
        kind: new IntProperty(0).private(),
        ...elementPickInputs(),
      },
    }
  }

  /** Picks the edge to start from, at a point in local mouse coords. */
  pickAt(ctx: ToolContext, x: number, y: number, ring: boolean): void {
    // face mode (and not the explicit ring ask) walks the face loop; otherwise
    // the edge loop, or the edge ring under ctrl-shift.
    const domains = this._domains(ctx)
    const faceMode = domains.includes(2) && !domains.includes(1) && !domains.includes(0)
    this.inputs.kind.setValue(ring ? 1 : faceMode ? 2 : 0)
    this._pick(ctx, 1, x, y)
  }

  exec(ctx: ToolContext) {
    const mesh = this._getMesh(ctx)
    const seed = mesh ? pickedElement(mesh, 1, this.inputs) : -1
    if (!mesh || seed < 0) {
      return
    }

    const state = this.inputs.mode.getValue() !== SelToolModes.SUB ? 1 : 0
    const log = this._log()
    log.selectionBeginStep()
    // Negative count = the loop was already fully selected and got toggled off.
    const n = log.selectLoop(mesh.mesh, seed, this.inputs.kind.getValue(), state)
    if (n > 0) {
      log.setActiveElem(1, seed)
    }
    log.selectionEndStep()
    this._logStepId = log.lastStepId()
    this._refreshOverlay(mesh, log)
  }
}

/**
 * Select the shortest edge-path from the active vertex to the clicked vertex;
 * the clicked vertex becomes the new active vertex. Click again to extend.
 */
export class SelectPathLiteMeshOp extends LiteMeshSelectStrokeOpBase<{
  path: FloatArrayProperty
  states: ListProperty<IntProperty>
}> {
  static tooldef() {
    return {
      toolpath: 'litemesh.select_path',
      uiname  : 'Select Shortest Path',
      icon    : Icons.SELECT_PATH,
      modal   : SelectPathHandler,
      inputs: {
        // The active vertex before the first click, which a project does not save, and then
        // each clicked vertex, all as a `vertRef`.
        path  : new FloatArrayProperty().private(),
        // Whether each click selects or deselects.
        states: new ListProperty<IntProperty>(new IntProperty()).private(),
      },
    }
  }

  addClick(mesh: LiteMesh, vert: number, state: number): void {
    const {path, states} = this.inputs
    const verts = path.getValue().length === 0 ? [this._log().activeVert(), vert] : [vert]
    for (const n of verts.flatMap((v) => vertRef(mesh, v))) {
      path.push(n)
    }
    states.push(state)
  }

  protected _editCount(): number {
    return Math.max(this.inputs.path.getValue().length / VERT_REF_SIZE - 1, 0)
  }

  protected _applyEdit(mesh: LiteMesh, log: IMeshLogSelect, i: number): void {
    const path = this.inputs.path.getValue()
    const vert = findVert(mesh, path, i + 1)
    const state = this.inputs.states.getListItem(i) as number
    if (i === 0) {
      log.setActiveElem(0, findVert(mesh, path, 0))
    }

    // From-active path select. With no prior active vertex the C++ side just
    // sets active and selects nothing.
    log.selectShortestPath(mesh.mesh, vert, state)
    log.selectOne(mesh.mesh, 0, vert, state !== 0)
    log.setActiveElem(0, vert)
  }
}

/**
 * Shared base for box-modeling topology ops. The C++ macro-op runs inside one
 * MeshLog step (so it's one undo press); since topology changes wholesale, the
 * spatial tree is rebuilt after exec/undo/redo (a perf follow-up is the
 * incremental dyntopo tree path). Undo/redo route through MeshLog.
 */
export abstract class LiteMeshTopoOpBase<
  Inputs extends PropertySlots = {},
  Outputs extends PropertySlots = {},
> extends LiteMeshOp<Inputs, Outputs> {
  _logStepId = -1

  _getMesh(ctx: ToolContext): LiteMesh | undefined {
    const data = ctx.scene?.objects?.active?.data
    return data instanceof LiteMesh ? data : undefined
  }

  _log(): IMeshLogSelect {
    const log = SculptPaintOp.ensureMeshLog() as unknown as IMeshLogSelect
    // Mirror the selectFlush feature flag into the C++ macro-ops each time (the
    // auto_defrag pattern: flags are read TS-side, never from C++).
    log.selectFlushPreferOpDomain = FeatureFlags.get('sculptcore.select_flush_prefer_op_domain')
    return log
  }

  undoPre(_ctx: ToolContext): void {}

  calcUndoMem(_ctx: ToolContext): number {
    const log = SculptPaintOp.meshLog
    return log && this._logStepId >= 0 ? log.stepMemSize(this._logStepId) : 0
  }

  onUndoDestroy(): void {
    const log = SculptPaintOp.meshLog
    if (log && this._logStepId >= 0) {
      log.freeStep(this._logStepId)
      this._logStepId = -1
    }
  }

  /** Rebuild the tree + normals + overlay after a topology change. */
  _afterTopoChange(mesh: LiteMesh): void {
    mesh.rebuildSpatialFromEdit()
    mesh.recalcNormals()
    mesh.regenBounds()
    const log = this._log()
    mesh.markSelectionDirty(log.activeVert(), log.activeEdge(), log.activeFace())
    window.redraw_viewport()
  }

  undo(ctx: ToolContext): void {
    const mesh = this._getMesh(ctx)
    const log = SculptPaintOp.meshLog
    if (mesh && log && this._logStepId >= 0) {
      log.undo(mesh.mesh, mesh.spatial)
      this._afterTopoChange(mesh)
    }
  }

  redo(ctx: ToolContext): void {
    const mesh = this._getMesh(ctx)
    const log = SculptPaintOp.meshLog
    if (mesh && log && this._logStepId >= 0) {
      log.redo(mesh.mesh, mesh.spatial)
      this._afterTopoChange(mesh)
    }
  }
}

/** Build the geom-op + TranslateOp macro for a "T" tool (one undo unit). The
 * geom op's `normalSpace` output is wired to the translate's constraint space and
 * the constraint is locked to that space's Z (the extrude normal). */
function makeTransformMacro(tool: ToolOp, constrainNormal = true, first?: ToolOp): ToolMacro<ToolContext> {
  const macro = new ToolMacro<ToolContext>()
  // `first` runs ahead of the geom op (e.g. a modal pick that sets up the
  // selection the op then acts on), still inside the one undo unit.
  if (first) {
    macro.add(first)
  }
  macro.add(tool)
  const translate = new TranslateOp()
  translate.inputs.selmask.setValue(SelMask.GEOM)
  macro.add(translate)
  if (constrainNormal) {
    // Lock the drag to the geom op's averaged normal (extrude/inset lift).
    translate.inputs.constraint.setValue([0, 0, 1])
    macro.connect(tool, 'normalSpace', translate, 'constraint_space')
  }
  return macro
}

/** Extrude the selected face region, then (with transform=1) grab the new region
 * along its averaged normal. */
export class LiteMeshExtrudeRegionOp extends LiteMeshTopoOpBase<{}, {normalSpace: Mat4Property}> {
  static tooldef() {
    return {
      toolpath: 'litemesh.extrude_region',
      uiname  : 'Extrude Region',
      icon    : Icons.EXTRUDE,
      // transform=1 chains a modal grab via a ToolMacro (one undo unit).
      inputs  : {transform: new BoolProperty(false).private()},
      outputs : {normalSpace: new Mat4Property()},
    }
  }

  static invoke(ctx: ViewContext, args: Record<string, unknown>): ToolOp {
    const tool = super.invoke(ctx, args) as unknown as LiteMeshExtrudeRegionOp
    if (args['transform']) {
      return makeTransformMacro(tool) as unknown as ToolOp
    }
    return tool as unknown as ToolOp
  }

  exec(ctx: ToolContext) {
    const mesh = this._getMesh(ctx)
    if (!mesh) {
      return
    }
    const log = this._log()
    const no = mesh.extrudeRegion(log)
    this._logStepId = log.lastStepId()
    this._afterTopoChange(mesh)
    const n = new Vector3(no.length === 3 ? no : [0, 0, 1])
    this.outputs.normalSpace.setValue(new Matrix4().makeNormalMatrix(n))
  }
}

/** Extrude each selected face individually (split adjacent faces), then grab. */
export class LiteMeshExtrudeIndividualOp extends LiteMeshTopoOpBase<{}, {normalSpace: Mat4Property}> {
  static tooldef() {
    return {
      toolpath: 'litemesh.extrude_individual',
      uiname  : 'Extrude Individual Faces',
      icon    : Icons.EXTRUDE_INDIVIDUAL,
      inputs  : {transform: new BoolProperty(false).private()},
      outputs : {normalSpace: new Mat4Property()},
    }
  }

  static invoke(ctx: ViewContext, args: Record<string, unknown>): ToolOp {
    const tool = super.invoke(ctx, args) as unknown as LiteMeshExtrudeIndividualOp
    if (args['transform']) {
      return makeTransformMacro(tool) as unknown as ToolOp
    }
    return tool as unknown as ToolOp
  }

  exec(ctx: ToolContext) {
    const mesh = this._getMesh(ctx)
    if (!mesh) {
      return
    }
    const log = this._log()
    const no = mesh.extrudeIndividual(log)
    this._logStepId = log.lastStepId()
    this._afterTopoChange(mesh)
    const n = new Vector3(no.length === 3 ? no : [0, 0, 1])
    this.outputs.normalSpace.setValue(new Matrix4().makeNormalMatrix(n))
  }
}

/** Extrude selected verts as wires, then (with transform=1) grab the duplicates. */
export class LiteMeshExtrudeWireOp extends LiteMeshTopoOpBase<{}, {normalSpace: Mat4Property}> {
  static tooldef() {
    return {
      toolpath: 'litemesh.extrude_wire',
      uiname  : 'Extrude Wire',
      icon    : Icons.EXTRUDE_WIRE,
      inputs  : {transform: new BoolProperty(false).private()},
      outputs : {normalSpace: new Mat4Property()},
    }
  }

  static invoke(ctx: ViewContext, args: Record<string, unknown>): ToolOp {
    const tool = super.invoke(ctx, args) as unknown as LiteMeshExtrudeWireOp
    if (args['transform']) {
      return makeTransformMacro(tool) as unknown as ToolOp
    }
    return tool as unknown as ToolOp
  }

  exec(ctx: ToolContext) {
    const mesh = this._getMesh(ctx)
    if (!mesh) {
      return
    }
    const log = this._log()
    const no = mesh.extrudeWireVerts(log)
    this._logStepId = log.lastStepId()
    this._afterTopoChange(mesh)
    const n = new Vector3(no.length === 3 ? no : [0, 0, 1])
    this.outputs.normalSpace.setValue(new Matrix4().makeNormalMatrix(n))
  }
}

/** Split (detach) the selected face region off the mesh, then (transform=1) grab
 * the detached piece with a free translate. */
export class LiteMeshSplitOffOp extends LiteMeshTopoOpBase<{}, {normalSpace: Mat4Property}> {
  static tooldef() {
    return {
      toolpath: 'litemesh.split_off',
      uiname  : 'Split Faces Off',
      icon    : Icons.SPLIT_FACES_OFF,
      inputs  : {transform: new BoolProperty(false).private()},
      outputs : {normalSpace: new Mat4Property()},
    }
  }

  static invoke(ctx: ViewContext, args: Record<string, unknown>): ToolOp {
    const tool = super.invoke(ctx, args) as unknown as LiteMeshSplitOffOp
    if (args['transform']) {
      // Free translate — drag the detached region anywhere.
      return makeTransformMacro(tool, false) as unknown as ToolOp
    }
    return tool as unknown as ToolOp
  }

  exec(ctx: ToolContext) {
    const mesh = this._getMesh(ctx)
    if (!mesh) {
      return
    }
    const log = this._log()
    const no = mesh.splitFacesOff(log)
    this._logStepId = log.lastStepId()
    this._afterTopoChange(mesh)
    const n = new Vector3(no.length === 3 ? no : [0, 0, 1])
    this.outputs.normalSpace.setValue(new Matrix4().makeNormalMatrix(n))
  }
}

/** Pattern subdivide of the selected edges (or the selected faces' edges) with a
 * user-defined number of cuts (Blender-style: each cut edge → numCuts+1 segments;
 * fully-cut quads grid, opposite-cut quads strip). Immediate, no transform.
 * `numCuts` is exposed in the redo panel so it can be tweaked after the op. */
export class LiteMeshSubdivideOp extends LiteMeshTopoOpBase<{numCuts: IntProperty}> {
  static tooldef() {
    return {
      toolpath: 'litemesh.subdivide',
      uiname  : 'Subdivide',
      icon    : Icons.SUBDIVIDE,
      inputs: {
        numCuts: new IntProperty(1, {range: [1, 32], base: 'none', display: 'none'}).saveLastValue(),
      },
    }
  }

  exec(ctx: ToolContext) {
    const mesh = this._getMesh(ctx)
    if (!mesh) {
      return
    }
    const log = this._log()
    mesh.subdivideEdges(log, this.inputs.numCuts.getValue())
    this._logStepId = log.lastStepId()
    this._afterTopoChange(mesh)
  }
}

/** Loop cut: cuts the ring under the ray `origin` + `dir` (object-local) and
 * leaves the new loop selected (grab/slide it afterward). The gesture previews
 * the ring and cuts on a click. The C++ side does the ray-cast + seed + cut; redo
 * replays via MeshLog. (Multi-cut + slide-on-create are later polish.) */
export class LiteMeshLoopCutOp extends LiteMeshTopoOpBase<{origin: Vec3Property; dir: Vec3Property}> {
  /** False when the ray missed the mesh, or hit something other than a quad strip. */
  didCut = false

  static tooldef() {
    return {
      toolpath: 'litemesh.loop_cut',
      uiname  : 'Loop Cut',
      icon    : Icons.EDGECUT,
      modal   : LoopCutHandler,
      inputs: {
        origin: new Vec3Property().private(),
        dir   : new Vec3Property().private(),
      },
    }
  }

  exec(ctx: ToolContext) {
    this.didCut = false

    const mesh = this._getMesh(ctx)
    const {origin, dir} = this.getInputs()
    if (!mesh || dir.dot(dir) === 0) {
      return
    }

    const log = this._log()
    const lastStep = log.lastStepId()
    const verts = mesh.loopCutAtRay(log, origin, dir)

    // a cut that made nothing can still have opened a step
    if (log.lastStepId() !== lastStep) {
      this._logStepId = log.lastStepId()
    }
    if (verts.length > 0) {
      this.didCut = true
      this._afterTopoChange(mesh)
    }
  }
}

/** Verts that slide along their tangents: `co = base + width·tangent`. */
interface ParametricTopo {
  /** `idx` as a bound vector, for markVertsMovedGPU. */
  idxVec: unknown
  idx: number[]
  base: number[]
  tangent: number[]
}

/**
 * Parametric inset of the selected face region. The first run builds the inset
 * ring (the C++ op emits each vert's base position + inward in-plane tangent),
 * and each run places its verts at `width`. Topology + final positions are one
 * undo step, which a gesture holds open across the drag. The custom-TransType
 * integration the draft sketches (§3c) is a later refinement.
 */
export class LiteMeshInsetOp extends LiteMeshTopoOpBase<{width: FloatProperty}> {
  /** Set while the step is open. */
  private _topo?: ParametricTopo

  static tooldef() {
    return {
      toolpath: 'litemesh.inset_region',
      uiname  : 'Inset Faces',
      icon    : Icons.INSET,
      modal   : WidthDragHandler,
      inputs  : {width: new FloatProperty(0, {base: 'none', display: 'none'})},
    }
  }

  /** Builds the topology in the open step. */
  protected _buildParametric(mesh: LiteMesh, log: unknown): ParametricTopo {
    return mesh.insetRegion(log)
  }

  private _openStep(mesh: LiteMesh): ParametricTopo {
    const log = this._log()
    log.selectionBeginStep()
    const topo = this._buildParametric(mesh, log)
    mesh.rebuildSpatialFromEdit()
    mesh.markSelectionDirty(log.activeVert(), log.activeEdge(), log.activeFace())
    return topo
  }

  private _closeStep(): void {
    if (this._topo) {
      const log = this._log()
      log.selectionEndStep()
      this._logStepId = log.lastStepId()
      this._topo = undefined
    }
  }

  reexec(ctx: ToolContext): void {
    const mesh = this._getMesh(ctx)
    if (!mesh) {
      return
    }

    this._topo ??= this._openStep(mesh)
    const {idxVec, idx, base, tangent} = this._topo
    const width = this.inputs.width.getValue()

    for (let i = 0; i < idx.length; i++) {
      const j = i * 3
      mesh.setVertCo(
        idx[i],
        base[j] + width * tangent[j],
        base[j + 1] + width * tangent[j + 1],
        base[j + 2] + width * tangent[j + 2]
      )
    }
    mesh.markVertsMovedGPU(idxVec)
    mesh.recalcNormals()
    mesh.regenBounds()
    window.redraw_viewport()
  }

  exec(ctx: ToolContext) {
    this.reexec(ctx)
    this._closeStep()
  }

  /** The step has to be closed before a cancelled gesture's undo. */
  finish(_ctx: ToolContext, _cancelled: boolean): void {
    this._closeStep()
  }
}

/**
 * Parametric vertex bevel — the edge-split family's bevel/chamfer. It runs as
 * the inset does; only the build differs: each selected interior-manifold vert
 * is replaced by an offset vert per incident edge (sliding along that edge)
 * plus a cap n-gon.
 */
export class LiteMeshBevelOp extends LiteMeshInsetOp {
  static tooldef() {
    return {
      toolpath: 'litemesh.bevel_verts',
      uiname  : 'Bevel Vertices',
      icon    : Icons.BEVEL,
      modal   : WidthDragHandler,
      inputs  : {width: new FloatProperty(0, {base: 'none', display: 'none'})},
    }
  }

  protected _buildParametric(mesh: LiteMesh, log: unknown): ParametricTopo {
    return mesh.bevelVerts(log)
  }
}

export const BoxModelSelectOps = [
  SelectAllLiteMeshOp,
  SelectBoxLiteMeshOp,
  SelectCircleLiteMeshOp,
  SelectNearestLiteMeshOp,
  SelectPolyGroupLiteMeshOp,
  SelectSimilarLiteMeshOp,
  SelectLoopLiteMeshOp,
  SelectPathLiteMeshOp,
]

export const BoxModelTopoOps = [
  LiteMeshExtrudeRegionOp,
  LiteMeshExtrudeIndividualOp,
  LiteMeshExtrudeWireOp,
  LiteMeshSplitOffOp,
  LiteMeshSubdivideOp,
  LiteMeshLoopCutOp,
  LiteMeshInsetOp,
  LiteMeshBevelOp,
  LiteMeshExtrudePolyGroupOp,
  LiteMeshAssignMaterialOp,
  LiteMeshAssignMaterialPolyGroupOp,
]

for (const op of BoxModelSelectOps) {
  ToolOp.register(op)
}
for (const op of BoxModelTopoOps) {
  ToolOp.register(op)
}

/**
 * The LeafMesh selection ToolOps — P12 §4, step 1. Every one of them is a thin
 * shell: the traversal lives in `select_geom.ts` (pure, unit-tested) and the
 * screen-space queries in P11's pick entry points.
 *
 * Undo is a snapshot of the three selection columns, taken in `undoPre` and put
 * back in `undo` (§7). LeafMesh handles are stable under tombstoned deletion, so
 * a snapshot stays meaningful; `calcUndoMem` reports the real byte count rather
 * than zero.
 *
 * An interactive op is driven by a handler that writes its inputs and applies it.
 * `exec` does the whole selection without the pointer, which is also what makes
 * redo work, since redo is `undoPre` + `exec`.
 */

import type {SceneObject, ToolContext, View3D, ViewContext} from '@framework/api'
import {ElementDomain, Icons, InvalidationKind, SelMask, SelToolModes} from '@framework/api'
import {
  BoolProperty,
  EnumProperty,
  FloatArrayProperty,
  FloatProperty,
  IntProperty,
  Mat4Property,
  PropertySlots,
  ToolHandler,
  ToolOp,
} from '@framework/pathux'
import type {GestureStart, ToolOpAny} from '@framework/pathux'

import {Domain} from './attrs.js'
import {ELEM_NONE} from './elem_array.js'
import {LeafMeshData} from './leafmesh.js'
import {pixelProjector, pixelsFromLocal, wantedDomains} from './pick.js'
import type {LeafMeshPickElem} from './pick_geom.js'
import {nearestByDomain, pickScreenCircle, pickScreenRect} from './pick_geom.js'
import type {SelectAction, SelectDomain, SelectionSnapshot, SimilarCriterion} from './select_geom.js'
import {
  applySelection,
  countSelected,
  linkedFrom,
  listSelected,
  restoreSelection,
  selectAll,
  similarTo,
  snapshotSelection,
} from './select_geom.js'

/** The toolmode fields the ops read, structurally so neither file imports the other. */
export interface ILeafMeshToolMode {
  leafMeshSelMode?: number
  selectRadius?: number
}

/** The parts of the view we touch that are not on `View3D`'s declared surface. */
interface SelModalView3D {
  getLocalMouse(x: number, y: number): {0: number; 1: number}
  overdraw?: {
    clear(): void
    line(a: number[], b: number[], color: string): unknown
    circle(p: number[], r: number, stroke?: string, fill?: string): unknown
  }
}

/** The modal context these ops reach into, named rather than cast ad hoc. */
interface SelModalCtx {
  view3d?: SelModalView3D & View3D
  object?: SceneObject
  toolmode?: ILeafMeshToolMode
}

/** `SelMask` bits to LeafMesh domains, defaulting to vertices. */
export function selMaskToDomains(mask: number): SelectDomain[] {
  const out: SelectDomain[] = []

  if (mask & SelMask.VERTEX) {
    out.push(Domain.VERT)
  }
  if (mask & SelMask.EDGE) {
    out.push(Domain.EDGE)
  }
  if (mask & SelMask.FACE) {
    out.push(Domain.FACE)
  }

  return out.length > 0 ? out : [Domain.VERT]
}

/** The pick layer's domain names, in the same vocabulary. */
const PICK_DOMAIN: Record<string, SelectDomain> = {
  vert: Domain.VERT,
  edge: Domain.EDGE,
  face: Domain.FACE,
}

export abstract class LeafMeshSelectOpBase<
  Inputs extends PropertySlots = {},
  Outputs extends PropertySlots = {},
> extends ToolOp<Inputs, Outputs> {
  _snap?: SelectionSnapshot

  _getData(ctx: ToolContext): LeafMeshData | undefined {
    const data = ctx.scene?.objects?.active?.data
    return data instanceof LeafMeshData ? data : undefined
  }

  /** Which domains the active toolmode's selection mode covers. */
  _domains(ctx: ToolContext): SelectDomain[] {
    const mode = (ctx as unknown as SelModalCtx).toolmode?.leafMeshSelMode
    return selMaskToDomains(mode ?? SelMask.VERTEX)
  }

  /** The domain a single-element pick writes: the first enabled one. */
  _pickDomain(ctx: ToolContext): SelectDomain {
    return this._domains(ctx)[0]
  }

  _refresh(data: LeafMeshData): void {
    data.invalidate(InvalidationKind.SELECTION)
    window.redraw_viewport()
  }

  undoPre(ctx: ToolContext): void {
    const data = this._getData(ctx)
    this._snap = data === undefined ? undefined : snapshotSelection(data.mesh)
  }

  undo(ctx: ToolContext): void {
    const data = this._getData(ctx)
    if (data !== undefined && this._snap !== undefined) {
      restoreSelection(data.mesh, this._snap)
      this._refresh(data)
    }
  }

  calcUndoMem(_ctx: ToolContext): number {
    return this._snap?.bytes ?? 0
  }
}

/**
 * What a selection made in the view keeps, besides its place on the screen. It keeps no
 * elements, because saving a mesh renumbers them.
 */
interface ViewPickSlots extends PropertySlots {
  /** From the object's space to pixels. */
  view: Mat4Property
  /** The domains that the selection mode had enabled, as a `SelMask`. Zero is no selection at all. */
  domains: IntProperty
}

/** The base of the selections made in the view, which pick again when they redo. */
abstract class LeafMeshPickOpBase<Inputs extends PropertySlots> extends LeafMeshSelectOpBase<Inputs & ViewPickSlots> {
  static pickInputs() {
    return {
      view   : new Mat4Property().private(),
      domains: new IntProperty(0).private(),
    }
  }

  /** Keeps the view that the gesture's screen positions belong to, and the domains it selects. */
  keepView(ctx: ToolContext, domains = this._domains(ctx)): void {
    const {view3d, object} = ctx as unknown as SelModalCtx
    if (view3d !== undefined && object !== undefined) {
      this.inputs.view.setValue(pixelsFromLocal(view3d, object))
      this.inputs.domains.setValue(domains.reduce((mask, domain) => mask | domainToMask(domain), 0))
    }
  }
}

/**
 * Select all / none / auto (auto = all when nothing is selected, else none).
 * Operates on every domain rather than the active selection mode, so A never
 * leaves stale selection behind in a domain the mode has switched away from.
 */
export class SelectAllLeafMeshOp extends LeafMeshSelectOpBase<{mode: EnumProperty}> {
  static tooldef() {
    return {
      toolpath: 'leafmesh.select_all',
      uiname  : 'Select All',
      icon    : Icons.TOGGLE_SEL_ALL,
      inputs: {
        mode: new EnumProperty(2, {enum: {ALL: 0, NONE: 1, AUTO: 2}}),
      },
    }
  }

  exec(ctx: ToolContext): void {
    const data = this._getData(ctx)
    if (data === undefined) {
      return
    }

    const domains: SelectDomain[] = [Domain.VERT, Domain.EDGE, Domain.FACE]
    let mode = this.inputs.mode.getValue()

    if (mode === 2) {
      let any = 0
      for (const d of domains) {
        any += countSelected(data.mesh, d)
      }
      mode = any > 0 ? 1 : 0
    }

    for (const d of domains) {
      selectAll(data.mesh, d, mode === 0)
    }
    this._refresh(data)
  }
}

/** The base of the selection gestures. Escape cancels one, and no other key does anything. */
abstract class SelectHandler<Op extends ToolOpAny> extends ToolHandler<Op, ViewContext> {
  protected get view3d(): (SelModalView3D & View3D) | undefined {
    return (this.ctx as unknown as SelModalCtx | undefined)?.view3d
  }

  end(cancelled = false): void {
    this.view3d?.overdraw?.clear()
    super.end(cancelled)
  }

  on_keydown(e: KeyboardEvent): void {
    if (e.code === 'Escape') {
      this.end(true)
    }
  }
}

/** Drags the rectangle of a {@link SelectBoxLeafMeshOp}. */
class SelectBoxHandler extends SelectHandler<SelectBoxLeafMeshOp> {
  mdown = false

  on_pointerdown(e: PointerEvent): void {
    const view3d = this.view3d
    if (view3d === undefined) {
      return
    }
    if (e.button === 2) {
      this.end(true)
      return
    }

    this.inputs.mode.setValue(e.shiftKey ? SelToolModes.SUB : SelToolModes.ADD)
    this.op.keepView(this.ctx!)

    const m = view3d.getLocalMouse(e.x, e.y)
    this.inputs.x1.setValue(m[0])
    this.inputs.y1.setValue(m[1])
    this.inputs.x2.setValue(m[0])
    this.inputs.y2.setValue(m[1])
    this.mdown = true
  }

  on_pointermove(e: PointerEvent): void {
    const view3d = this.view3d
    if (!this.mdown || view3d === undefined) {
      return
    }

    const m = view3d.getLocalMouse(e.x, e.y)
    this.inputs.x2.setValue(m[0])
    this.inputs.y2.setValue(m[1])
    this._drawRect(view3d)
  }

  on_pointerup(_e: PointerEvent): void {
    if (this.mdown) {
      this.apply()
    }
    this.end()
  }

  private _drawRect(view3d: SelModalView3D): void {
    const overdraw = view3d.overdraw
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

/**
 * Box select. The rubber band is drawn live; the selection itself is applied in
 * `exec`, once, when the drag commits — so redo replays it without the pointer.
 */
export class SelectBoxLeafMeshOp extends LeafMeshPickOpBase<{
  mode: EnumProperty
  x1: FloatProperty
  y1: FloatProperty
  x2: FloatProperty
  y2: FloatProperty
}> {
  static tooldef() {
    return {
      toolpath: 'leafmesh.select_box',
      uiname  : 'Box Select',
      icon    : Icons.SELECT_BOX,
      modal   : SelectBoxHandler,
      inputs: {
        mode: new EnumProperty(SelToolModes.ADD, {enum: SelToolModes}).private(),
        x1  : new FloatProperty(0).private(),
        y1  : new FloatProperty(0).private(),
        x2  : new FloatProperty(0).private(),
        y2  : new FloatProperty(0).private(),
        ...LeafMeshPickOpBase.pickInputs(),
      },
    }
  }

  exec(ctx: ToolContext): void {
    const data = this._getData(ctx)
    const {mode, x1, y1, x2, y2, view, domains} = this.getInputs()
    if (data === undefined || domains === 0) {
      return
    }

    const hits = pickScreenRect(
      data.mesh,
      pixelProjector(view),
      wantedDomains(domains),
      Math.min(x1, x2),
      Math.min(y1, y2),
      Math.max(x1, x2),
      Math.max(y1, y2)
    )
    applyPicks(data, hits, mode === SelToolModes.SUB ? 'sub' : 'add')
    this._refresh(data)
  }
}

/** Paints a selection with a circle, while the button is held. */
class SelectCircleHandler extends SelectHandler<SelectCircleLeafMeshOp> {
  mdown = false

  start(ctx: ViewContext, how?: GestureStart) {
    if (this.ended) {
      return
    }

    const radius = (ctx as unknown as SelModalCtx).toolmode?.selectRadius
    if (radius) {
      this.inputs.radius.setValue(radius)
    }
    this.op.keepView(ctx)
    super.start(ctx, how)
  }

  private _stamp(e: PointerEvent): void {
    const view3d = this.view3d
    if (view3d === undefined) {
      return
    }

    const m = view3d.getLocalMouse(e.x, e.y)
    this.op.addStamp(m[0], m[1], e.shiftKey ? 0 : 1)
    this.apply()
  }

  private _drawCircle(e: PointerEvent): void {
    const view3d = this.view3d
    const overdraw = view3d?.overdraw
    if (view3d === undefined || !overdraw) {
      return
    }

    const m = view3d.getLocalMouse(e.x, e.y)
    overdraw.clear()
    overdraw.circle([m[0], m[1]], this.inputs.radius.getValue(), 'white')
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
    } else {
      super.on_keydown(e)
    }
  }
}

/** Numbers per stamp of a circle select: its centre, and 1 to select or 0 to deselect. */
const STAMP_SIZE = 3

/** Circle/brush select. `exec` repeats every stamp of the drag, so one drag is one undo step. */
export class SelectCircleLeafMeshOp extends LeafMeshPickOpBase<{
  radius: FloatProperty
  stamps: FloatArrayProperty
}> {
  /** How much of `stamps` has been applied. */
  private _applied = 0

  static tooldef() {
    return {
      toolpath: 'leafmesh.select_circle',
      uiname  : 'Circle Select',
      icon    : Icons.CIRCLE_SEL,
      modal   : SelectCircleHandler,
      inputs: {
        radius: new FloatProperty(25, {range: [1, 500], base: 'none', display: 'none'}).saveLastValue(),
        stamps: new FloatArrayProperty().private(),
        ...LeafMeshPickOpBase.pickInputs(),
      },
    }
  }

  addStamp(x: number, y: number, state: number): void {
    const {stamps} = this.inputs
    stamps.push(x)
    stamps.push(y)
    stamps.push(state)
  }

  undoPre(ctx: ToolContext): void {
    super.undoPre(ctx)
    this._applied = 0
  }

  /** Applies only the stamps added since the last run. */
  reexec(ctx: ToolContext): void {
    const data = this._getData(ctx)
    const {radius, stamps, view, domains} = this.getInputs()
    if (data === undefined || domains === 0) {
      return
    }

    const project = pixelProjector(view)
    for (; this._applied < stamps.length; this._applied += STAMP_SIZE) {
      const [x, y, state] = stamps.slice(this._applied, this._applied + STAMP_SIZE)
      const hits = pickScreenCircle(data.mesh, project, wantedDomains(domains), x, y, radius)
      applyPicks(data, hits, state ? 'add' : 'sub')
    }
    this._refresh(data)
  }

  exec(ctx: ToolContext): void {
    this._applied = 0
    this.reexec(ctx)
  }
}

/** Waits for the click of a {@link SelectNearestLeafMeshOp}. */
class SelectNearestHandler extends SelectHandler<SelectNearestLeafMeshOp> {
  on_pointerdown(e: PointerEvent): void {
    const view3d = this.view3d
    if (view3d === undefined) {
      this.end(true)
      return
    }

    const m = view3d.getLocalMouse(e.x, e.y)
    this.op.pickAt(this.ctx!, m[0], m[1])
    this.inputs.toggle.setValue(e.shiftKey)

    this.apply()
    this.end()
  }
}

/** How many pixels a click can miss an element by. */
const CLICK_RADIUS = 1

/**
 * Click select: plain click replaces, shift toggles, and the picked element
 * becomes active. A caller that already has the position calls `pickAt` and runs
 * it non-modally.
 */
export class SelectNearestLeafMeshOp extends LeafMeshPickOpBase<{
  toggle: BoolProperty
  x: FloatProperty
  y: FloatProperty
}> {
  static tooldef() {
    return {
      toolpath: 'leafmesh.select_nearest',
      uiname  : 'Select',
      icon    : Icons.CURSOR_ARROW,
      modal   : SelectNearestHandler,
      inputs: {
        toggle: new BoolProperty(false).private(),
        x     : new FloatProperty(0).private(),
        y     : new FloatProperty(0).private(),
        ...LeafMeshPickOpBase.pickInputs(),
      },
    }
  }

  /** Keeps a click at a point in local mouse coords, for `exec` to select there. */
  pickAt(ctx: ToolContext, x: number, y: number): void {
    this.inputs.x.setValue(x)
    this.inputs.y.setValue(y)
    this.keepView(ctx, [this._pickDomain(ctx)])
  }

  exec(ctx: ToolContext): void {
    const data = this._getData(ctx)
    const {toggle, x, y, view, domains} = this.getInputs()
    if (data === undefined || domains === 0) {
      return
    }

    const hits = pickScreenCircle(data.mesh, pixelProjector(view), wantedDomains(domains), x, y, CLICK_RADIUS)
    const [elem] = nearestByDomain(hits).values()

    if (elem === undefined) {
      // Clicking empty space clears, which is what every modeler does.
      if (!toggle) {
        this._clearAll(data)
        this._refresh(data)
      }
      return
    }

    const target = PICK_DOMAIN[elem.type]
    if (!toggle) {
      this._clearAll(data)
    }

    applySelection(data.mesh, target, [elem.index], toggle ? 'toggle' : 'add')
    data.setActiveElement(toElementDomain(target), elem.index)
    this._refresh(data)
  }

  /** A plain click replaces the whole selection, not just the picked domain. */
  private _clearAll(data: LeafMeshData): void {
    for (const d of [Domain.VERT, Domain.EDGE, Domain.FACE] as SelectDomain[]) {
      applySelection(data.mesh, d, [], 'replace')
      data.setActiveElement(toElementDomain(d), undefined)
    }
  }
}

/** Grow the current selection to every element connected to it. */
export class SelectLinkedLeafMeshOp extends LeafMeshSelectOpBase<{deselect: BoolProperty}> {
  static tooldef() {
    return {
      toolpath: 'leafmesh.select_linked',
      uiname  : 'Select Linked',
      inputs: {
        deselect: new BoolProperty(false),
      },
    }
  }

  exec(ctx: ToolContext): void {
    const data = this._getData(ctx)
    if (data === undefined) {
      return
    }

    const action: SelectAction = this.inputs.deselect.getValue() ? 'sub' : 'add'
    for (const domain of this._domains(ctx)) {
      const seeds = listSelected(data.mesh, domain)
      if (seeds.length > 0) {
        applySelection(data.mesh, domain, linkedFrom(data.mesh, domain, seeds), action)
      }
    }
    this._refresh(data)
  }
}

const SIMILAR_CRITERIA: Record<string, number> = {
  FACE_SIDES    : 0,
  FACE_AREA     : 1,
  FACE_NORMAL   : 2,
  FACE_COPLANAR : 3,
  FACE_HOLES    : 4,
  EDGE_LENGTH   : 5,
  EDGE_FACES    : 6,
  EDGE_DIRECTION: 7,
  VERT_EDGES    : 8,
  VERT_FACES    : 9,
}

const SIMILAR_NAMES = Object.keys(SIMILAR_CRITERIA) as SimilarCriterion[]

/** Seeded from the active element, which is what makes the result predictable. */
export class SelectSimilarLeafMeshOp extends LeafMeshSelectOpBase<{
  criterion: EnumProperty
  threshold: FloatProperty
}> {
  static tooldef() {
    return {
      toolpath: 'leafmesh.select_similar',
      uiname  : 'Select Similar',
      inputs: {
        criterion: new EnumProperty(0, {enum: SIMILAR_CRITERIA}),
        threshold: new FloatProperty(0.01, {range: [0, 1], base: 'none', display: 'none'}).saveLastValue(),
      },
    }
  }

  exec(ctx: ToolContext): void {
    const data = this._getData(ctx)
    if (data === undefined) {
      return
    }

    const criterion = SIMILAR_NAMES[Number(this.inputs.criterion.getValue())]
    const domain = criterion.startsWith('FACE') ? Domain.FACE : criterion.startsWith('EDGE') ? Domain.EDGE : Domain.VERT

    const active = data.getActiveElement(toElementDomain(domain))
    const seed = active ?? listSelected(data.mesh, domain)[0] ?? ELEM_NONE
    if (seed === ELEM_NONE) {
      ctx.error('Select Similar needs an active element')
      return
    }

    const matches = similarTo(data.mesh, domain, seed, criterion, this.inputs.threshold.getValue())
    applySelection(data.mesh, domain, matches, 'add')
    this._refresh(data)
  }
}

/** One domain's `SelMask` bit — the inverse of {@link selMaskToDomains}. */
function domainToMask(domain: SelectDomain): number {
  return domain === Domain.FACE ? SelMask.FACE : domain === Domain.EDGE ? SelMask.EDGE : SelMask.VERTEX
}

/**
 * The contract's `ElementDomain` and the addon's `Domain` agree numerically for
 * the three modeling domains, but the active-element API is typed on the former.
 */
function toElementDomain(domain: SelectDomain): ElementDomain {
  return domain as unknown as ElementDomain
}

/** Apply a pick result, grouping by domain so `replace` clears only once. */
function applyPicks(data: LeafMeshData, elements: readonly LeafMeshPickElem[], action: SelectAction): void {
  const byDomain = new Map<SelectDomain, number[]>()

  for (const elem of elements) {
    const domain = PICK_DOMAIN[elem.type]
    if (domain === undefined) {
      continue
    }

    const list = byDomain.get(domain)
    if (list === undefined) {
      byDomain.set(domain, [elem.index])
    } else {
      list.push(elem.index)
    }
  }

  for (const [domain, handles] of byDomain) {
    applySelection(data.mesh, domain, handles, action)
  }
}

export const LEAFMESH_SELECT_OPS = [
  SelectAllLeafMeshOp,
  SelectBoxLeafMeshOp,
  SelectCircleLeafMeshOp,
  SelectNearestLeafMeshOp,
  SelectLinkedLeafMeshOp,
  SelectSimilarLeafMeshOp,
]

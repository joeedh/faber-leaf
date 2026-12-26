import {TransformData, TransDataType, PropModes, SnapModes, TransDataList, ITransDataType} from './transform_base.js'
// Same reason, for transform_base.js: the hub already depends on this module,
// so routing the interface through it keeps framework_api.ts out of one more
// import cycle (§8).
export {SnapModes, TransDataElem, TransDataList, TransDataType} from './transform_base.js'
export type {ITransDataType, TransformDefine} from './transform_base.js'
import {
  ToolOp,
  FlagProperty,
  EnumProperty,
  Vec3Property,
  Mat4Property,
  FloatProperty,
  BoolProperty,
  PropertySlots,
  StringSetProperty,
  ContextLike,
  ToolDef,
} from '../../../path.ux/scripts/pathux.js'
import {SelMask} from '../../../core/select_types.js'
import {InvalidationKind} from '../../../core/geometry_contract.js'
import {Vector3, EulerOrders, Matrix4} from '../../../util/vectormath.js'
import {View3DOp} from '../view3d_ops.js'
import {RotateHandler, ScaleHandler, TranslateHandler} from './transform_handlers.js'
import {invalidatableOf} from '../../../core/data_kinds.js'

import type {ViewContext} from '../../../core/context.js'

type TransformOpInputs = {
  types: StringSetProperty
  value: Vec3Property
  space: Mat4Property
  snapMode: EnumProperty
  constraint: Vec3Property
  constraint_space: Mat4Property
  selmask: FlagProperty
  propMode: EnumProperty
  propRadius: FloatProperty
  propEnabled: BoolProperty
}

type UndoMap = {[name: string]: unknown}

/*
Transform refactor:

- Allow passing custom TransDataType classes
- Allow working on UI data (e.g. non-saved)
  so widgets can use transform more flexibly.

* */

export class TransformOp<InputSet extends PropertySlots = {}, OutputSet extends PropertySlots = {}> extends View3DOp<
  InputSet & TransformOpInputs,
  OutputSet
> {
  /** What the op transforms. Set by `genTransData` and dropped when the op ends. */
  tdata: TransformData | undefined
  center: Vector3
  /** The proportional radius `tdata` was collected with. */
  _dataRadius: number | undefined
  _types: ITransDataType[] | undefined
  _undo: UndoMap

  constructor() {
    super()

    this.tdata = undefined
    this.center = new Vector3()
    this._undo = {}
  }

  /** The transform that the inputs describe. */
  makeMatrix(): Matrix4 {
    return new Matrix4()
  }

  /** Collects the elements to transform and the point they are transformed around. */
  gather(ctx: ViewContext) {
    this.genTransData(ctx)
    this.center = this.calcCenter(ctx, this.inputs.selmask.getValue())
  }

  exec(ctx: ViewContext) {
    this.gather(ctx)
    this.applyTransform(ctx, this.makeMatrix())
    //prevent reference leaks from keeping this.tdata around
    this.tdata = undefined
  }

  /** Transforms the elements that the gesture collected as it started, from where they were then. */
  reexec(ctx: ViewContext) {
    if (this.inputs.propRadius.getValue() !== this._dataRadius) {
      // the new radius reaches other elements, which the undo has to cover
      this.applyTransform(ctx, new Matrix4())
      this.undoPre(ctx)
    }
    this.applyTransform(ctx, this.makeMatrix())
  }

  finish(ctx: ViewContext, cancelled: boolean) {
    if (cancelled) {
      this.applyTransform(ctx, new Matrix4())
    }
    this.tdata = undefined

    //make sure selection buffer doesn't get messed up by
    //partial update, do a full sync to gpu on mouse up

    // Capability-narrowed rather than kind-tested: any provider that declares
    // INVALIDATION gets the end-of-modal position flush.
    for (const ob of ctx.selectedObjects) {
      invalidatableOf(ob.data)?.invalidate(InvalidationKind.POSITIONS)
    }
  }

  static canRun<CTX extends ContextLike>(_ctx: CTX, _toolop?: ToolOp | undefined): boolean {
    const ctx = _ctx as unknown as ViewContext
    return ctx.view3d !== undefined
  }

  setConstraintFromString(c: string) {
    const axis = new Vector3()
    const map: {[key: string]: number} = {
      x: 0,
      y: 1,
      z: 2,
    }

    for (let i = 0; i < c.length; i++) {
      const ax = c[i].toLowerCase()

      if (ax in map) {
        axis[map[ax] as 0 | 1 | 2] = 1.0
      }
    }

    this.inputs.constraint.setValue(axis)
    return this
  }

  static invoke(ctx: ViewContext, args: Record<string, unknown>) {
    const tool = super.invoke(ctx, args) as TransformOp

    if ('constraint' in args) {
      tool.setConstraintFromString(args.constraint as string)
    }

    //console.log("TRANSFROM INVOKE", args);

    if (!('selmask' in args)) {
      tool.inputs.selmask.setValue(ctx.selectMask)
    }

    if (!('propEnabled' in args)) {
      tool.inputs.propEnabled.setValue(ctx.scene.propEnabled)
    }

    if (!('propMode' in args)) {
      tool.inputs.propMode.setValue(ctx.scene.propMode)
    }

    if (!('propRadius' in args)) {
      tool.inputs.propRadius.setValue(ctx.scene.propRadius)
    }

    return tool
  }

  static tooldef(): ToolDef {
    return {
      uiname: 'transform base',

      inputs: {
        types           : TransDataType.buildTypesProp(TransDataType.defaultTypeNames()).private(),
        value           : new Vec3Property(),
        space           : new Mat4Property().private(),
        snapMode        : new EnumProperty(SnapModes.NONE, {enum: SnapModes}),
        constraint      : new Vec3Property([1.0, 1.0, 1.0]).private(), //locked constraint axes
        constraint_space: new Mat4Property().private(),
        selmask         : new FlagProperty('GEOM', {enum: SelMask}).private(),
        propMode: new EnumProperty(0, {
          enum       : PropModes,
          uiname     : 'Prop Mode',
          description: 'Proportional (magnet) mode',
        }),
        propRadius: new FloatProperty(0.125, {
          apiname    : 'propradius',
          uiname     : 'Prop Radius',
          description: 'Proportional radius',
        }),
        propEnabled     : new BoolProperty(false),
      },
    }
  }

  getTransTypes(ctx: ViewContext) {
    if (this._types !== undefined) {
      return this._types
    }

    this._types = []
    for (const name of this.inputs.types.getValue()) {
      // A name can outlive its type: it is saved in the op's inputs, and the
      // addon that contributed the type can be disabled between runs (§8).
      const type = TransDataType.getClass(name)

      // eslint-disable-next-line @typescript-eslint/prefer-optional-chain -- kept explicit; see unit/transform_registry.test.ts
      if (!type || !type.isValid(ctx, this)) {
        continue
      }
      this._types.push(type)
    }

    return this._types
  }

  genTransData(ctx: ViewContext) {
    const tdata = (this.tdata = new TransformData())
    const propradius = (this._dataRadius = this.inputs.propRadius.getValue())
    const selmask = this.inputs.selmask.getValue()

    const propmode: number | undefined = !this.inputs.propEnabled.getValue()
      ? undefined
      : Number(this.inputs.propMode.getValue())

    for (const type of this.getTransTypes(ctx)) {
      let list = type.genData(ctx, selmask, propmode as number, propradius, this)
      if (list === undefined || list.length === 0) {
        continue
      }

      list.type = type

      if (!(list instanceof TransDataList)) {
        list = new TransDataList(type, list)
      }

      tdata.push(list)
    }

    return tdata
  }

  calcCenter(ctx: ViewContext, selmask: number) {
    const center = new Vector3()
    let tot = 0.0

    for (const list of this.tdata!) {
      if (!list.type.isValid(ctx, this)) {
        continue
      }

      const cent2 = list.type.getCenter(ctx, list, selmask)
      if (cent2 !== undefined) {
        center.add(cent2)
        tot++
      }
    }

    if (tot > 0) {
      center.mulScalar(1.0 / tot)
    }

    return center
  }

  calcUndoMem(ctx: ViewContext) {
    let tot = 0

    const types = this.getTransTypes(ctx)
    const map: {[name: string]: ITransDataType} = {}
    for (const t of types) {
      map[t.transformDefine().name] = t
    }

    for (const k in this._undo) {
      const ud = this._undo[k]
      const type = map[k]

      tot += type.calcUndoMem ? type.calcUndoMem(ctx, ud) : 0
    }

    return tot
  }

  undoPre(ctx: ViewContext) {
    this.genTransData(ctx)
    this._undo = {}

    for (const list of this.tdata!) {
      this._undo[list.type.transformDefine().name] = list.type.undoPre(ctx, list)
    }
  }

  undo(ctx: ViewContext) {
    const udata = this._undo
    for (const k in udata) {
      for (const type of this.getTransTypes(ctx)) {
        if (type.transformDefine().name === k) {
          type.undo(ctx, udata[k])
        }
      }
    }

    window.redraw_viewport()
  }

  applyTransform(ctx: ViewContext, mat: Matrix4) {
    const tdata = this.tdata!
    const do_prop = this.inputs.propEnabled.getValue()

    for (const list of tdata) {
      for (const td of list) {
        list.type.applyTransform(ctx, td, do_prop, mat, this)
      }

      list.type.update(ctx, list)
    }

    window.redraw_viewport(true)
  }
}

export class TranslateOp extends TransformOp {
  static tooldef() {
    return {
      uiname     : 'Translate',
      description: 'Translation tool',
      toolpath   : 'view3d.translate',
      modal      : TranslateHandler,
      inputs     : {},
      icon       : -1,
    }
  }

  makeMatrix() {
    const mat = new Matrix4()

    let off = new Vector3(this.inputs.value.getValue())
    //off.mul(this.inputs.constraint.getValue());

    const con = this.inputs.constraint.getValue()
    if (con.dot(con) !== 3.0) {
      const cmat = this.inputs.constraint_space.getValue()
      const icmat = new Matrix4(cmat)
      icmat.invert()

      off = new Vector3(off)
      off.multVecMatrix(icmat)
      //off.mul(this.inputs.constraint.getValue());
      off.multVecMatrix(cmat)
    }

    mat.translate(off[0], off[1], off[2])

    return mat
  }
}

ToolOp.register(TranslateOp)

export class ScaleOp extends TransformOp {
  static tooldef() {
    return {
      uiname     : 'Scale',
      description: 'Scale tool',
      toolpath   : 'view3d.scale',
      modal      : ScaleHandler,
      inputs     : {},
      icon       : -1,
    }
  }

  makeMatrix() {
    const mat = new Matrix4()

    let off = new Vector3(this.inputs.value.getValue())
    //off.mul(this.inputs.constraint.getValue());
    const cent = this.center

    const con = this.inputs.constraint.getValue()
    mat.translate(cent[0], cent[1], cent[2])

    if (con.dot(con) !== 3.0) {
      const cmat = this.inputs.constraint_space.getValue()
      const icmat = new Matrix4(cmat)
      icmat.invert()

      off = new Vector3(off)
      off.multVecMatrix(icmat)
      //off.mul(this.inputs.constraint.getValue());
      off.multVecMatrix(cmat)

      mat.scale(1.0 + off[0], 1.0 + off[1], 1.0 + off[2])
    } else {
      mat.scale(off[0], off[1], off[2])
    }
    mat.translate(-cent[0], -cent[1], -cent[2])

    return mat
  }
}

ToolOp.register(ScaleOp)

export class RotateOp<Inputs extends PropertySlots = {}, Outputs extends PropertySlots = {}> extends TransformOp<
  Inputs & {
    euler: Vec3Property
  },
  Outputs
> {
  static tooldef() {
    return {
      uiname     : 'Rotate',
      description: 'Rotate',
      toolpath   : 'view3d.rotate',
      modal      : RotateHandler,
      inputs: {
        euler: new Vec3Property(),
      },
      icon       : -1,
    }
  }

  makeMatrix() {
    const mat = new Matrix4()

    const cent = this.center

    const con = this.inputs.constraint.getValue()
    let eul = this.inputs.euler.getValue()

    const axismap: {[key: number]: number} = {
      3: 2, //xy
      5: 1, //zy,
      6: 0, //xz,
      0: 0,
      1: 0,
      2: 1,
      4: 2,
    }

    if (con.dot(con) !== 3.0) {
      eul = new Vector3(eul)

      let mask = 0
      for (let i = 0; i < con.length; i++) {
        mask |= con[i] !== 0.0 ? 1 << i : 0
      }

      const axis = axismap[mask]

      const cmat = this.inputs.constraint_space.getValue()
      const icmat = new Matrix4(cmat)
      icmat.invert()

      //console.log(cmat.toString());

      const mat2 = new Matrix4()
      mat2.euler_rotate_order(eul[0], eul[1], eul[2], EulerOrders.XYZ)
      mat2.multiply(cmat)

      //avoid gimble lock
      const order = axis === 1 ? EulerOrders.YZX : EulerOrders.XYZ

      mat2.decompose(new Vector3(), eul, undefined, undefined, undefined, order)

      eul[(axis + 1) % 3] = 0
      eul[(axis + 2) % 3] = 0

      mat.euler_rotate_order(eul[0], eul[1], eul[2], order)
      mat.multiply(icmat)
    } else {
      mat.euler_rotate_order(eul[0], eul[1], eul[2], EulerOrders.XYZ)
    }

    const mat2 = new Matrix4()
    //mat2.translate(-off[0], -off[1], -off[2]);
    mat2.translate(cent[0], cent[1], cent[2])
    mat2.multiply(mat)
    mat2.translate(-cent[0], -cent[1], -cent[2])
    //mat2.translate(off[0], off[1], off[2]);

    return mat2
  }
}

ToolOp.register(RotateOp)

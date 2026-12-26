import {Vector2} from '../util/vectormath.js'
import {IntProperty, BoolProperty, EnumProperty, ToolHandler, ToolOp, ListProperty} from '../path.ux/scripts/pathux.js'
import {ObjectFlags} from './sceneobject.js'

import {SelMask, SelToolModes, SelOneToolModes} from '../core/select_types.js'

export class ObjectSelectOpBase extends ToolOp {
  constructor() {
    super()
  }

  static tooldef() {
    return {}
  }

  execPre() {
    window.redraw_viewport()
  }

  calcUndoMem(ctx) {
    return 256
  }

  undoPre(ctx) {
    let ud = (this._undo = {
      flags: {},
    })

    let scene = ctx.scene

    for (let ob of scene.objects) {
      ud.flags[ob.lib_id] = ob.flag
    }

    ud.active = scene.objects.active !== undefined ? scene.objects.active.lib_id : -1
    ud.highlight = scene.objects.highlight !== undefined ? scene.objects.highlight.lib_id : -1
  }

  undo(ctx) {
    let ud = this._undo
    let flags = ud.flags
    let datalib = ctx.datalib
    let scene = ctx.scene

    for (let k in flags) {
      let ob = datalib.get(parseInt(k))

      if (ob === undefined) {
        // eslint-disable-next-line no-console
        console.error('error in object select op base undo', k)
        continue
      }

      let flag = flags[k]

      scene.objects.setSelect(ob, flag & ObjectFlags.SELECT)
      ob.flag = flag
    }

    ud.active = datalib.get(ud.active)
    ud.highlight = datalib.get(ud.highlight)

    scene.objects.setActive(ud.active)
    scene.objects.setHighlight(ud.highlight)

    window.updateDataGraph()
    window.redraw_all()
  }
}

export class ObjectSelectOneOp extends ObjectSelectOpBase {
  constructor() {
    super()
  }

  static tooldef() {
    return {
      uiname  : 'Select One (Object)',
      name    : 'object_select',
      toolpath: 'object.selectone',
      icon    : -1,
      inputs: {
        mode     : new EnumProperty('UNIQUE', {enum: SelOneToolModes}),
        objectId : new IntProperty(-1).private(),
        setActive: new BoolProperty(true),
      },
    }
  }

  static invoke(ctx, args) {
    let tool = new this()

    if ('mode' in args) {
      tool.inputs.mode.setValue(args.mode)
    }

    if ('objectId' in args) {
      tool.inputs.objectId.setValue(args.objectId)
    }

    if ('setActive' in args) {
      tool.inputs.setActive.setValue(args.setActive)
    }

    return tool
  }

  exec(ctx) {
    let mode = this.inputs.mode.getValue()
    let scene = ctx.scene
    let ob = this.inputs.objectId.getValue()

    ob = ctx.datalib.get(ob)

    if (ob === undefined) {
      // eslint-disable-next-line no-console
      console.error('error in SelectOneOp', ob, this.inputs.objectId.getValue())
      return
    }

    if (mode === SelOneToolModes.UNIQUE) {
      scene.objects.clearSelection()
      scene.objects.setSelect(ob, true)

      if (this.inputs.setActive.getValue()) {
        scene.objects.setActive(ob)
      }
    } else {
      if (this.inputs.setActive.getValue() && mode == SelOneToolModes.ADD) {
        scene.objects.setActive(ob)
      }

      scene.objects.setSelect(ob, mode === SelOneToolModes.ADD)
    }
  }
}

ToolOp.register(ObjectSelectOneOp)

export class ObjectToggleSelectOp extends ObjectSelectOpBase {
  constructor() {
    super()
  }

  static tooldef() {
    return {
      uiname  : 'Toggle Select All (Object)',
      name    : 'toggle_select_all',
      toolpath: 'object.toggle_select_all',
      icon    : -1,
      inputs: ToolOp.inherit({
        mode: new EnumProperty('AUTO', {enum: SelToolModes}),
      }),
    }
  }

  static invoke(ctx, args) {
    let tool = new this()

    if ('mode' in args) {
      tool.inputs.mode.setValue(args.mode)
    }

    return tool
  }

  exec(ctx) {
    let mode = this.inputs.mode.getValue()
    let scene = ctx.scene

    if (mode == SelToolModes.AUTO) {
      mode = SelToolModes.ADD

      for (let ob of scene.objects.selected.editable) {
        mode = SelToolModes.SUB
        break
      }
    }

    for (let ob of scene.objects.editable) {
      scene.objects.setSelect(ob, mode == SelToolModes.ADD)
    }
  }
}

ToolOp.register(ObjectToggleSelectOp)

/** Drags the rectangle of an {@link ObjectBoxSelectOp}. */
class ObjectBoxSelectHandler extends ToolHandler {
  mdown = false
  startPos = new Vector2()
  endPos = new Vector2()

  end(cancelled = false) {
    this.ctx?.view3d.overdraw?.clear()
    super.end(cancelled)
  }

  on_pointerdown(e) {
    let mpos = this.ctx.view3d.getLocalMouse(e.x, e.y)

    this.startPos.load(mpos)
    this.endPos.load(mpos)
    this.mdown = true
  }

  on_pointermove(e) {
    if (!this.mdown) {
      return
    }

    let view3d = this.ctx.view3d
    this.endPos.load(view3d.getLocalMouse(e.x, e.y))
    this._drawRect(view3d)
  }

  on_pointerup(e) {
    if (this.mdown) {
      this.endPos.load(this.ctx.view3d.getLocalMouse(e.x, e.y))
      this.sample()
      this.apply()
    }

    this.end()
  }

  _drawRect(view3d) {
    if (!view3d.overdraw) {
      return
    }

    view3d.overdraw.clear()

    let a = this.startPos
    let b = this.endPos
    let color = 'white'

    let p1 = [a[0], a[1]]
    let p2 = [b[0], a[1]]
    let p3 = [b[0], b[1]]
    let p4 = [a[0], b[1]]

    view3d.overdraw.line(p1, p2, color)
    view3d.overdraw.line(p2, p3, color)
    view3d.overdraw.line(p3, p4, color)
    view3d.overdraw.line(p4, p1, color)
  }

  /** Puts the objects in the rectangle in the op's inputs. */
  sample() {
    let ctx = this.ctx
    let view3d = ctx.view3d

    let min = new Vector2([Math.min(this.startPos[0], this.endPos[0]), Math.min(this.startPos[1], this.endPos[1])])
    let max = new Vector2([Math.max(this.startPos[0], this.endPos[0]), Math.max(this.startPos[1], this.endPos[1])])

    let selmask = ctx.selectMask || SelMask.OBJECT
    let prop = this.inputs.objectIds

    for (let ob of view3d.sortedObjects) {
      if (!ob.data) {
        continue
      }

      let ret = ob.data.castScreenRect(ctx, view3d, ob, selmask, min, max)
      if (ret.elements.length > 0) {
        prop.push(ob.lib_id)
      }
    }
  }
}

export class ObjectBoxSelectOp extends ObjectSelectOpBase {
  static tooldef() {
    return {
      uiname  : 'Box Select (Object)',
      name    : 'object_box_select',
      toolpath: 'object.select_box',
      icon    : -1,
      modal   : ObjectBoxSelectHandler,
      inputs: ToolOp.inherit({
        mode     : new EnumProperty('ADD', {enum: SelToolModes}),
        objectIds: new ListProperty(new IntProperty()).private(),
      }),
    }
  }

  exec(ctx) {
    let scene = ctx.scene
    let mode = this.inputs.mode.getValue()

    for (let id of this.inputs.objectIds) {
      let ob = ctx.datalib.get(id)
      if (ob === undefined) {
        continue
      }

      scene.objects.setSelect(ob, mode !== SelToolModes.SUB)
    }

    window.redraw_viewport(true)
  }
}

ToolOp.register(ObjectBoxSelectOp)

import {Vector3, Vector2, Vector4, Matrix4, Quat} from '../../util/vectormath.js'
import {
  GestureStart,
  PropertySlots,
  TempGeometry,
  ToolHandler,
  ToolOp,
  ToolOpAny,
  UndoFlags,
  eventWasTouch,
  keymap,
} from '../../path.ux/scripts/pathux.js'
import {Icons} from '../icon_enum.js'
import {SelMask} from '../../core/select_types.js'
import {CallbackNode} from '../../core/graph.js'
import {DependSocket} from '../../core/graphsockets.js'
import {CastModes, castViewRay} from './findnearest.js'
import {Shapes} from '../../webgl/simplemesh_shapes.js'
import {Shaders} from '../../shaders/shaders.js'
import {Camera} from '../../webgl/webgl.js'
import type {ToolContext, ViewContext} from '../../core/context.js'

export class ViewSelected<Inputs extends PropertySlots = {}, Outputs extends PropertySlots = {}> extends ToolOp<
  Inputs,
  Outputs,
  ToolContext
> {
  constructor() {
    super()
  }

  static tooldef() {
    return {
      uiname     : 'View Selected',
      toolpath   : 'view3d.view_selected',
      description: 'Zoom Out',
      icon       : Icons.ZOOM_OUT,
      undoflag   : UndoFlags.NO_UNDO,
    }
  }

  exec(ctx: ToolContext) {
    ;(ctx as ViewContext).view3d.viewSelected()
  }
}

ToolOp.register(ViewSelected)

class CenterViewHandler extends TempGeometry(ToolHandler<CenterViewOp, ViewContext>) {
  p: Vector3 | undefined
  node: CallbackNode | undefined

  start(ctx: ViewContext, how?: GestureStart) {
    if (this.ended) {
      return
    }
    super.start(ctx, how)

    this.node = CallbackNode.create(
      'view3d.center_at_mouse',
      this.draw.bind(this),
      {
        onDrawPost: new DependSocket(),
      },
      {}
    )

    ctx.graph.add(this.node)
    const vnode = ctx.view3d.getGraphNode()

    vnode!.outputs.onDrawPost.connect(this.node.inputs.onDrawPost)
  }

  end(cancelled = false) {
    if (this.node !== undefined) {
      this.ctx!.graph.remove(this.node)
      this.node = undefined
    }

    super.end(cancelled)
  }

  draw() {
    const ctx = this.ctx!
    const view3d = ctx.view3d
    const gl = view3d.gl

    const mat = new Matrix4()
    const co = new Vector3(this.p)
    const w = view3d.project(co)
    const s = w * 0.05

    gl.enable(gl.DEPTH_TEST)
    gl.depthMask(true)

    if (this.p === undefined) {
      return
    }

    mat.translate(this.p[0], this.p[1], this.p[2])
    mat.scale(s, s, s)

    const cam = view3d.camera

    Shapes.SPHERE.draw(
      gl,
      {
        projectionMatrix: cam.rendermat,
        objectMatrix    : mat,
        color           : [1, 0.4, 0.2, 1.0],
      },
      Shaders.WidgetMeshShader
    )
  }

  on_pointerup(e: PointerEvent) {
    this.on_pointermove(e)

    if (this.p !== undefined && !isNaN(this.p.dot(this.p))) {
      this.ctx!.view3d.camera.target.load(this.p)
    }

    this.end()
  }

  on_pointermove(e: PointerEvent) {
    const ctx = this.ctx!
    const view3d = ctx.view3d
    const mpos = view3d.getLocalMouse(e.x, e.y)

    const overdraw = this.getOverdraw()

    window.redraw_viewport()

    overdraw.clear()
    overdraw.circle([e.x, e.y], 35, 'red')

    //castViewRay(ctx, selectMask, mpos, view3d, mode=CastModes.FRAMEBUFFER) {
    const mpos3 = new Vector3([mpos[0], mpos[1], 0])
    const ret = castViewRay(ctx, SelMask.OBJECT | SelMask.GEOM, mpos3, view3d, CastModes.FRAMEBUFFER)

    if (ret.length > 0) {
      this.p = new Vector3(ret[0].p3d)
    } else {
      this.p = undefined
    }

    window.redraw_viewport()
  }
}

export class CenterViewOp extends ToolOp {
  static tooldef() {
    return {
      uiname     : 'Center View',
      toolpath   : 'view3d.center_at_mouse',
      description: 'Recenter View At Mouse',
      icon       : Icons.FIX_VIEW,
      modal      : CenterViewHandler,
      undoflag   : UndoFlags.NO_UNDO,
    }
  }
}

ToolOp.register(CenterViewOp)

/*
let cssmap = {
  "red" : [1,0,0,1],
  "yellow" : [1,1,0,1],
  "green" : [0,1,0,1],
  "teal" : [0,1,1,1],
  "purple" : [1,0,1,1],
  "orange" : [1,0.55,0.25,1],
  "brown"  : [0.7, 0.4, 0.3, 1],
  "white"  : [1.0,1.0,1.0,1.0],
  "black" : [0,0,0,1],
  "grey" : [0.7, 0.7, 0.7, 1.0]
};

function css2rgba(css) {
  css = css.toLowerCase().trim();

  let rgb = (r, g, b) => {
    return [r/255, g/255, b/255, 1.0];
  }

  let rgba = (r, g, b, a) => {
    let ret = rgb(r, g, b);
    ret[3] = a;
    return ret;
  }

  if (css.match("rgb")) {
    return eval(css);
  } else {
    return cssmap[css];
  }
}

window.css2rgba = css2rgba;
//*/

export {View3DHandler, View3DOp} from './view3d_ops_base.js'

/** A drag that moves the camera. The camera is view state, so the drag adds no undo step, and
 * Escape and Enter leave the camera where it is. */
class ViewDragHandler<Op extends ToolOpAny> extends ToolHandler<Op, ViewContext> {
  first = true
  last_mpos = new Vector2()
  start_mpos = new Vector2()
  start_camera: Camera | undefined

  on_keydown(e: KeyboardEvent) {
    if (e.keyCode == keymap['Escape'] || e.keyCode == keymap['Enter']) {
      this.end()
    }
  }
}

class OrbitHandler extends ViewDragHandler<OrbitTool> {
  on_pointermove(e: PointerEvent) {
    e.preventDefault()

    const view3d = this.ctx!.view3d
    const camera = view3d.camera
    const mpos = view3d.getLocalMouse(e.x, e.y)
    const x = mpos[0]
    const y = mpos[1]

    if (this.first) {
      this.start_camera = this.ctx!.view3d.camera.copy()
      this.start_mpos[0] = x
      this.start_mpos[1] = y
      this.last_mpos[0] = x
      this.last_mpos[1] = y
      this.first = false
      this.start_camera = new Camera()
      this.start_camera.load(camera)
      return
    }

    let dx = x - this.start_mpos[0]
    let dy = -(y - this.start_mpos[1])
    const scale = 0.0055

    const dx2 = x - this.start_mpos[0]
    const dy2 = -(y - this.start_mpos[1])
    const sign = Math.sign(dx * dx2 + dy * dy2)

    this.last_mpos[0] = x
    this.last_mpos[1] = y

    dx *= scale
    dy *= scale

    const len = Math.sqrt(dx ** 2 + dy ** 2)

    //camera.load(this.start_camera);

    camera.load(this.start_camera!)
    camera.pos.sub(camera.target)

    const n = new Vector4()
    const nmat2 = new Matrix4(camera.cameramat)
    nmat2.makeRotationOnly()
    nmat2.invert()

    n[0] = dy
    n[1] = -dx
    n[2] = 0.0
    n[3] = 0.0

    n.multVecMatrix(nmat2)
    n.normalize()

    const quat = new Quat()
    quat.axisAngleToQuat(n, len * sign)
    const ymat = quat.toMatrix()

    const mat = new Matrix4()
    mat.multiply(ymat)
    //mat.multiply(zmat);

    //mat.invert();

    camera.pos.multVecMatrix(mat)

    const nmat = new Matrix4(mat)
    nmat.makeRotationOnly()
    camera.up.multVecMatrix(nmat)

    //camera.up.normalize();
    //camera.up.load(n).cross([0, 0, 1])
    //camera.up.cross(n).normalize()

    camera.pos.add(camera.target)
    window.redraw_viewport(true)

    view3d.onCameraChange()
  }

  on_pointerup(e: PointerEvent) {
    e.stopPropagation()

    this.end()
  }
}

export class OrbitTool extends ToolOp {
  static tooldef() {
    return {
      uiname     : 'Orbit View',
      toolpath   : 'view3d.orbit',
      description: 'Orbit the view',
      modal      : OrbitHandler,
      undoflag   : UndoFlags.NO_UNDO,
      flag       : 0,
    }
  }
}

ToolOp.register(OrbitTool)

class TouchData {
  pos: Vector2
  startpos: Vector2
  lastpos: Vector2
  delta: Vector2
  id: number

  constructor(x: number, y: number, id: number) {
    this.pos = new Vector2([x, y])
    this.startpos = this.pos.copy()
    this.lastpos = this.pos.copy()
    this.delta = new Vector2()
    this.id = id
  }
}

class TouchViewHandler extends ViewDragHandler<TouchViewTool> {
  touches: TouchData[] = []
  _touches: {[key: number]: number} = {}

  pan(dx: number, dy: number) {
    const view3d = this.ctx!.view3d
    const camera = view3d.camera

    const p = new Vector3(camera.target)

    //console.log(dx, dy);

    view3d.project(p)
    p[0] += -dx
    p[1] += -dy
    view3d.unproject(p)

    p.sub(camera.target)

    camera.pos.add(p)
    camera.target.add(p)
    camera.regen_mats(camera.aspect)
  }

  on_pointermove(e: PointerEvent) {
    const view3d = this.ctx!.view3d
    const camera = view3d.camera

    // eslint-disable-next-line no-console
    console.warn('TOUCH', e.pointerId, e.which)

    if (this.first) {
      this.start_camera = camera.copy()
      this.first = false
    }

    const pos = view3d.getLocalMouse(e.x, e.y)

    //console.log(ts[i].identifier, "ID", this.touches);
    if (!(e.pointerId in this._touches)) {
      const touch = new TouchData(pos[0], pos[1], e.pointerId)
      this._touches[e.pointerId] = this.touches.length
      this.touches.push(touch)
    } else {
      const i2 = this._touches[e.pointerId]
      if (this.touches[i2] === undefined) {
        this.touches[i2] = new TouchData(pos[0], pos[1], i2)
      } else {
        this.touches[i2].delta.load(pos).sub(this.touches[i2].pos)

        this.touches[i2].lastpos.load(this.touches[i2].pos)
        this.touches[i2].pos.load(pos)
      }
    }

    const cent = new Vector2()
    let tottouch = 0
    for (const t of this.touches) {
      if (t !== undefined) {
        cent.add(t.pos)
        tottouch++
      }
    }
    if (tottouch > 0) {
      cent.mulScalar(1.0 / tottouch)
    }

    if (tottouch === 1) {
      const t = this.touches[0]

      if (t !== undefined) {
        this.orbit(t.delta[0], t.delta[1])
      }

      //reset touche starts for zoom
      for (const touch of this.touches) {
        if (touch !== undefined) {
          touch.startpos.load(touch.pos)
        }
      }
    } else if (tottouch > 1) {
      const touches = this.touches
      const off = new Vector2()

      for (let i = 0; i < tottouch; i++) {
        if (touches[i]) {
          off.add(touches[i].delta)
        }
      }

      off.mulScalar(1.0 / tottouch)
      this.pan(off[0], off[1])

      const a = touches[0].startpos.vectorDistance(touches[1].startpos)
      const b = touches[0].pos.vectorDistance(touches[1].pos)

      const scale = a / b
      //console.log("zoom fac:", scale);

      this.zoom(scale)
    }

    window.redraw_viewport(true)
    view3d.onCameraChange()
  }

  on_pointerup(e: PointerEvent) {
    if (eventWasTouch(e)) {
      for (let i = 0; i < this.touches.length; i++) {
        if (this.touches[i].id === e.pointerId) {
          //this.touches[i] = undefined;
          delete this._touches[e.pointerId]
          this.touches.remove(this.touches[i])
          break
        }
      }

      this._touches = {}
      for (let i = 0; i < this.touches.length; i++) {
        this._touches[this.touches[i].id] = i
      }

      let ok = this.touches.length !== 0
      for (const t of this.touches) {
        if (t !== undefined) {
          ok = true
        }
      }

      if (ok) {
        return
      }
    }

    e.stopPropagation()

    this.end()
  }

  zoom(scale: number) {
    const view3d = this.ctx!.view3d
    const camera = view3d.camera

    camera.pos.load(this.start_camera!.pos)
    camera.pos.sub(this.start_camera!.target).mulScalar(scale).add(this.start_camera!.target)

    camera.regen_mats(camera.aspect)
  }

  orbit(dx: number, dy: number) {
    dy = -dy

    const view3d = this.ctx!.view3d
    const camera = view3d.camera
    const scale = 0.0055

    dx *= scale
    dy *= scale

    //camera.load(this.start_camera);

    camera.pos.sub(camera.target)

    const n = new Vector4()
    n[0] = 0 //x - this.start_mpos[0];
    n[1] = -1 //-(y - this.start_mpos[1]);
    n[2] = camera.near + 0.01
    n[3] = 0.0

    const ntmp = new Vector3(camera.pos)
    ntmp.cross(camera.up).normalize()
    n[0] = ntmp[0]
    n[1] = ntmp[1]
    n[2] = ntmp[2]
    n[3] = 0.0
    n.normalize()

    //n.multVecMatrix(camera.irendermat);

    const n2 = new Vector4()
    n2[0] = 1 //x - this.start_mpos[0];
    n2[1] = 0 //-(y - this.start_mpos[1]);
    n2[2] = camera.near + 0.01
    n2[3] = 0.0

    n2.zero()
    n2[2] = 1

    let quat = new Quat()
    quat.axisAngleToQuat(n, -dy)
    const ymat = quat.toMatrix()

    quat = new Quat()
    quat.axisAngleToQuat(n2, -dx)
    const zmat = quat.toMatrix()

    const mat = new Matrix4()
    mat.multiply(ymat)
    mat.multiply(zmat)

    camera.pos.multVecMatrix(mat)

    const n3 = new Vector3(camera.pos)
    n3.normalize()

    if (Math.abs(n3[2]) < 0.9) {
      //camera.up.normalize();
      camera.up.load(n3).cross(new Vector3([0, 0, 1]))
      camera.up.cross(n3).normalize()
    } else {
      camera.up.multVecMatrix(mat)
      camera.up.normalize()
    }

    camera.pos.add(camera.target)
  }
}

export class TouchViewTool extends ToolOp {
  static tooldef() {
    return {
      uiname     : 'MultiTouch View Manipulate',
      toolpath   : 'view3d.touchview',
      description: 'Orbit the view',
      modal      : TouchViewHandler,
      undoflag   : UndoFlags.NO_UNDO,
      flag       : 0,
    }
  }
}

ToolOp.register(TouchViewTool)

class PanHandler extends ViewDragHandler<PanTool> {
  on_pointermove(e: PointerEvent) {
    const view3d = this.ctx!.view3d
    const camera = view3d.camera
    const mpos = view3d.getLocalMouse(e.x, e.y)
    const x = mpos[0]
    const y = mpos[1]

    if (this.first) {
      this.start_camera = this.ctx!.view3d.camera.copy()
      this.start_mpos[0] = x
      this.start_mpos[1] = y
      this.last_mpos[0] = x
      this.last_mpos[1] = y
      this.first = false
      return
    }

    const dx = x - this.last_mpos[0]
    const dy = y - this.last_mpos[1]

    this.last_mpos[0] = x
    this.last_mpos[1] = y

    const p = new Vector3(camera.target)

    view3d.project(p)
    p[0] += -dx
    p[1] += -dy
    view3d.unproject(p)

    p.sub(camera.target)

    camera.pos.add(p)
    camera.target.add(p)
    camera.regen_mats(camera.aspect)

    window.redraw_viewport(true)
    view3d.onCameraChange()
  }

  on_pointerup(e: PointerEvent) {
    this.end()
  }
}

export class PanTool extends ToolOp {
  static tooldef() {
    return {
      uiname     : 'Pan View',
      toolpath   : 'view3d.pan',
      description: 'Pan the view',
      modal      : PanHandler,
      undoflag   : UndoFlags.NO_UNDO,
      flag       : 0,
    }
  }
}

ToolOp.register(PanTool)

class ZoomHandler extends ViewDragHandler<ZoomTool> {
  on_pointermove(e: PointerEvent) {
    const view3d = this.ctx!.view3d
    const camera = view3d.camera
    const mpos = view3d.getLocalMouse(e.x, e.y)
    const x = mpos[0]
    const y = mpos[1]

    if (this.first) {
      this.start_camera = this.ctx!.view3d.camera.copy()
      this.start_mpos[0] = x
      this.start_mpos[1] = y
      this.last_mpos[0] = x
      this.last_mpos[1] = y
      this.first = false
      return
    }

    const dy = y - this.start_mpos[1]

    let len = this.start_camera!.pos.vectorDistance(this.start_camera!.target)

    len = Math.log(len) / Math.log(2)

    len += 0.01 * dy
    len = Math.max(len, -5.0)
    len = Math.pow(2.0, len)

    camera.pos.load(this.start_camera!.pos)
    camera.pos.sub(this.start_camera!.target).normalize().mulScalar(len).add(this.start_camera!.target)

    camera.regen_mats(camera.aspect)

    window.redraw_viewport(true)
    view3d.onCameraChange()
  }

  on_pointerup(e: PointerEvent) {
    this.end()
  }
}

export class ZoomTool extends ToolOp {
  static tooldef() {
    return {
      uiname     : 'Zoom View',
      toolpath   : 'view3d.zoom',
      description: 'Zoom the view',
      modal      : ZoomHandler,
      undoflag   : UndoFlags.NO_UNDO,
      flag       : 0,
    }
  }
}

ToolOp.register(ZoomTool)

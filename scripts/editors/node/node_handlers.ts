/** The gestures of the ops in `node_ops.ts`. */
import {GestureStart, TempGeometry, ToolHandler} from '../../path.ux/scripts/pathux.js'
import {Vector2} from '../../util/vectormath.js'
import {ModalFlags} from '../../core/modalflags.js'
import type {ViewContext} from '../../core/context.js'
import type {ConnectNodeOp, NodeTranslateOp} from './node_ops.js'
import type {NodeSocketElem} from './node_socket_ui.js'

/** Drags the selected nodes. */
export class NodeTranslateHandler extends ToolHandler<NodeTranslateOp, ViewContext> {
  first = true
  start_mpos = new Vector2()

  start(ctx: ViewContext, how?: GestureStart) {
    if (this.ended) {
      return
    }
    super.start(ctx, how)
    ctx.setModalFlag(ModalFlags.TRANSFORMING)
  }

  end(cancelled = false) {
    if (this.running && !this.ended) {
      this.ctx!.clearModalFlag(ModalFlags.TRANSFORMING)
    }
    super.end(cancelled)
  }

  on_pointermove(e: PointerEvent): void {
    const ctx = this.ctx!
    const ned = this.op.getNodeEditor(ctx)
    if (ned === undefined) {
      return
    }

    const scale = ned.velpan.scale
    const mpos = new Vector2([e.pageX / scale[0], e.pageY / scale[1]])

    if (this.first) {
      this.start_mpos.load(mpos)
      this.first = false
      return
    }

    this.inputs.offset.setValue(mpos.sub(this.start_mpos))
    this.apply()
    this.op.updateAllEditors(ctx)
  }

  on_pointerup(e: PointerEvent): void {
    this.end(e.button !== 0)
  }
}

/** Drags a line from sock1, and connects it to the compatible socket it is dropped on. */
export class ConnectNodeHandler extends TempGeometry(ToolHandler<ConnectNodeOp, ViewContext>) {
  last_sock2?: NodeSocketElem

  start(ctx: ViewContext, how?: GestureStart) {
    if (this.ended) {
      return
    }
    super.start(ctx, how)

    // the old connection comes loose as the drag starts
    if (this.inputs.disconnectSockID.getValue() >= 0) {
      this.apply()
    }
  }

  end(cancelled = false) {
    this._clearHighlight()
    super.end(cancelled)
  }

  private _clearHighlight(): void {
    if (this.last_sock2?.isHighlight) {
      this.last_sock2.isHighlight = false
      this.last_sock2.setCSS()
    }
  }

  on_pointermove(e: PointerEvent): void {
    const ctx = this.ctx!

    const graph = this.op.fetchGraph(ctx)
    if (!graph) {
      return
    }

    // note: reports an error notification to the user on failure
    const ned = this.op.getNodeEditor(ctx)
    if (ned === undefined) {
      return
    }

    const mpos = new Vector2([e.x, e.y])

    const sock1 = graph.sock_idmap.get(this.inputs.sock1_id.getValue())
    const uisock1 = sock1 ? ned.getUISocket(sock1) : undefined

    this.resetTempGeom()

    if (uisock1 === undefined || sock1 === undefined) {
      return
    }

    const p = new Vector2(uisock1.getAbsPos(true))
    ned.project(p, true)

    this.makeTempLine(p, mpos, 'orange')

    const p2 = ned.getLocalMouse(mpos[0], mpos[1])

    this.inputs.sock2_id.setValue(-1)
    this.inputs.node2_id.setValue(-1)
    this._clearHighlight()

    const sock2 = ned.findSocket(p2[0], p2[1])

    if (sock2 === undefined) {
      return
    }

    this.last_sock2 = sock2
    sock2.updateSocketRef()

    let ok = sock2.socket !== sock1 && sock2.socket!.node !== sock1.node
    ok = ok && sock2.socket!.socketType !== sock1.socketType

    if (ok) {
      this.inputs.sock2_id.setValue(sock2.socket!.graph_id)
      this.inputs.node2_id.setValue(sock2.socket!.node.graph_id)

      sock2.isHighlight = true
      sock2.setCSS()
    }
  }

  on_pointerup(e: PointerEvent): void {
    const cancelled = e.button !== 0
    if (!cancelled && this.inputs.sock2_id.getValue() >= 0) {
      this.apply()
    }
    this.end(cancelled)
  }
}

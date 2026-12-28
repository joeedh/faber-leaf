/**
 * ToolOp base and gesture handler that drive a brush stroke through
 * `BrushStrokeDriver` (stroke_driver.ts) instead of the legacy
 * queue/timer/feedTask machinery in `PaintOpBase`. The op owns the projection /
 * param / raycast adapters over View3D, and `StrokeHandler` the pointer
 * plumbing; subclasses of the op implement `applyDab` (apply one
 * evenly-spaced PaintSample to their geometry) and `makeRayCast` (so the driver
 * can place control points in world space). Mirroring, undo logging and the
 * actual dab application all stay in the subclass — this base is purely the
 * input → evenly-spaced-sample pipeline.
 */
import * as util from '../../../../scripts/util/util.js'
import type {ToolContext, ViewContext} from '../../../../scripts/core/context.js'
import {BrushProperty, PaintSample, PaintSampleProperty, PaintToolModeBase} from './stroke_base.js'
import {BrushFlags, BrushRadiusModes, SculptTools} from '../../../../scripts/brush/index'
import {
  AnchoredLiveMode,
  BrushStrokeDriver,
  IBrushStrokeDriver,
  IStrokeProjection,
  StrokeInput,
  StrokeMethod,
  StrokeParamProvider,
  StrokeParams,
  StrokeRayCast,
  StrokeSpaceMode,
} from './stroke_driver.js'
import {NativeStrokeDriver} from './stroke_driver_native.js'
import {FeatureFlags} from '@framework/api'
import {getWasmImmediate} from '@sculptcore/api/api'

import {
  Curve1DProperty,
  Vec2Property,
  FlagProperty,
  GestureStart,
  keymap,
  Mat4Property,
  Matrix4,
  ToolHandler,
  ToolOp,
  PropertySlots,
} from '../../../../scripts/path.ux/scripts/pathux.js'

export abstract class StrokeDriverOp<
  Inputs extends PropertySlots = {},
  Outputs extends PropertySlots = {},
> extends ToolOp<
  {
    brush: BrushProperty //
    samples: PaintSampleProperty //
    symmetryAxes: FlagProperty //
    falloff: Curve1DProperty //
    rendermat: Mat4Property //
    viewportSize: Vec2Property
  } & Inputs,
  Outputs,
  ToolContext
> {
  /** How many of the samples the running gesture has applied. */
  appliedSamples = 0

  static tooldef(): any {
    return {
      inputs: {
        brush       : new BrushProperty(),
        samples     : new PaintSampleProperty(),
        symmetryAxes: new FlagProperty(undefined, {enum: {X: 1, Y: 2, Z: 4}}),
        falloff     : new Curve1DProperty(),
        rendermat   : new Mat4Property(),
        viewportSize: new Vec2Property(),
      },
    }
  }

  /** Apply one evenly-spaced dab to the subclass's geometry. */
  abstract applyDab(ctx: ToolContext | ViewContext, ps: PaintSample): void
  /** World-space ray cast used to place the driver's control points (and, in
   * WORLD space mode, to measure spacing). Return undefined to run screen-only. */
  abstract makeRayCast(ctx: ViewContext): StrokeRayCast | undefined

  /** Override to drive even spacing in world units instead of screen pixels. */
  getSpaceMode(): StrokeSpaceMode {
    return StrokeSpaceMode.SCREEN
  }

  /** Override to switch the driver off the default arc-length Path walk onto
   * StrokeMethod.ANCHORED or .DRAG_DOT. */
  getStrokeMethod(): StrokeMethod {
    return StrokeMethod.PATH
  }

  /** ANCHORED only: which scalar the anchor->cursor drag drives live. */
  getAnchoredLiveMode(): AnchoredLiveMode {
    return AnchoredLiveMode.RADIUS
  }

  /** Object local->world matrix so the driver emits object-local PaintSamples
   * (positions + view vectors in the sculpt mesh's own space). Return undefined
   * to keep samples in world space (the default). */
  getObjectMatrix(_ctx: ViewContext): Matrix4 | undefined {
    return undefined
  }

  /** Lifts feedTask's getchannel(): pressure -> dynamics-resolved brush params. */
  makeParamProvider(): StrokeParamProvider {
    const brush = this.inputs.brush.getValue()
    return (pressure: number): StrokeParams => {
      const getchannel = (key: string, val: number): number => {
        const ch = brush.dynamics.getChannel(key)
        if (ch?.useDynamics) {
          return val * ch.curve.evaluate(pressure)
        }
        return val
      }
      return {
        radius  : getchannel('radius', brush.radius),
        strength: getchannel('strength', brush.strength),
        spacing : getchannel('spacing', brush.spacing),
        color   : brush.color,
      }
    }
  }

  makeProjection(ctx: ViewContext): IStrokeProjection {
    const {view3d} = ctx
    return {
      project   : (co, mat) => view3d.project(co, mat),
      unproject : (co, imat) => view3d.unproject(co, imat),
      getViewVec: (x, y) => view3d.getViewVec(x, y),
      cameraPos : () => view3d.activeCamera.pos,
      rendermat : () => view3d.activeCamera.rendermat,
      glSize    : () => view3d.glSize,
      size      : () => view3d.size!,
      camNear   : () => view3d.activeCamera.near,
    }
  }

  /** Bound `sculptcore::spatial::SpatialTree` for the geometry under the
   * stroke. Undefined (the default) means the C++ driver has nothing to
   * raycast, so the TS driver is used regardless of the feature flag. */
  getSpatialTree(_ctx: ViewContext): unknown | undefined {
    return undefined
  }

  /** Pick the C++ sampler when `sculptcore.cpp_stroke_driver` is on and the
   * subclass can hand it a spatial tree; otherwise the TS one. */
  makeDriver(ctx: ViewContext, useCpp: boolean = FeatureFlags.get('sculptcore.cpp_stroke_driver')): IBrushStrokeDriver {
    const radiusIsWorld = this.inputs.brush.getValue().radiusMode === BrushRadiusModes.WORLD
    const wasm = getWasmImmediate()
    const spatial = wasm && useCpp ? this.getSpatialTree(ctx) : undefined

    if (wasm && spatial !== undefined) {
      return new NativeStrokeDriver({
        wasm,
        spatial,
        projection      : this.makeProjection(ctx),
        spaceMode       : this.getSpaceMode(),
        objectMatrix    : () => this.getObjectMatrix(ctx),
        strokeMethod    : this.getStrokeMethod(),
        anchoredLiveMode: this.getAnchoredLiveMode(),
        radiusIsWorld,
      })
    }

    return new BrushStrokeDriver({
      projection      : this.makeProjection(ctx),
      spaceMode       : this.getSpaceMode(),
      rayCast         : this.makeRayCast(ctx),
      objectMatrix    : () => this.getObjectMatrix(ctx),
      strokeMethod    : this.getStrokeMethod(),
      anchoredLiveMode: this.getAnchoredLiveMode(),
      radiusIsWorld,
    })
  }

  undoPre(_ctx: ToolContext): void {
    this.appliedSamples = 0
  }

  /** Applies the dabs that arrived since the last call. */
  reexec(ctx: ToolContext): void {
    const samples = this.inputs.samples.getValue()
    while (this.appliedSamples < samples.length) {
      this.applyDab(ctx, samples[this.appliedSamples++])
    }
  }
}

const WAITING_EVENTS = ['pointermove', 'pointerup', 'pointercancel'] as const

/** Turns the pointer's moves into the evenly spaced samples of a stroke. */
export class StrokeHandler<Op extends StrokeDriverOp = StrokeDriverOp> extends ToolHandler<Op, ViewContext> {
  driver: IBrushStrokeDriver | undefined
  /** Pressure->params resolver, built once per stroke in start. */
  paramProvider: StrokeParamProvider | undefined
  timer: number | undefined
  /** most recent raw pointer event; supplies modifiers/pressure to the driver */
  lastEvent: PointerEvent | undefined
  /** What the pressed pointer did before the gesture could start. */
  private waiting: PointerEvent[] = []
  private readonly pressId: number | undefined

  /** `press` starts the stroke, which may first wait for an earlier tool to finish. The caller
   * calls `stopWaiting` once the toolstack has started the stroke or refused it. */
  constructor(press?: PointerEvent) {
    super()
    this.pressId = press?.pointerId
    if (press) {
      for (const type of WAITING_EVENTS) {
        window.addEventListener(type, this.hearWaiting, true)
      }
    }
  }

  private readonly hearWaiting = (e: PointerEvent): void => {
    if (e.pointerId === this.pressId) {
      this.waiting.push(e)
    }
  }

  /** Stops collecting the events that come before the start, and returns them. */
  stopWaiting(): PointerEvent[] {
    for (const type of WAITING_EVENTS) {
      window.removeEventListener(type, this.hearWaiting, true)
    }
    return this.waiting.splice(0)
  }

  start(ctx: ViewContext, how?: GestureStart): void {
    const waiting = this.stopWaiting()
    if (this.ended) {
      return
    }
    this.paramProvider = this.op.makeParamProvider()
    this.driver = this.op.makeDriver(ctx)

    void super.start(ctx, how)
    this.timer = window.setInterval(() => this.flushDriver(), 5)

    for (const e of waiting) {
      if (e.type === 'pointermove') {
        this.on_pointermove(e)
      } else if (e.type === 'pointerup') {
        this.on_pointerup(e)
      } else {
        this.end(true)
      }
    }
  }

  getInvertFromEvent(e: PointerEvent): boolean {
    let invert = false
    const brush = this.inputs.brush.getValue()
    const mode = brush.tool

    if (
      e.ctrlKey &&
      mode !== SculptTools.PAINT &&
      mode !== SculptTools.PAINT_SMOOTH &&
      mode !== SculptTools.POLYGROUP
    ) {
      invert = true
    }
    if (brush.flag & BrushFlags.INVERT) {
      invert = !invert
    }
    return invert
  }

  getPressure(e: PointerEvent): number {
    if (e.pointerType === 'touch' || e.pointerType === 'pen') {
      return e.pressure
    }
    return 1.0
  }

  toStrokeInput(e: PointerEvent): StrokeInput {
    const twistE = e as PointerEvent & {twist?: number}
    // Poly-group "extend" is on ctrl (shift smooths instead, see sculptcore
    // on_mousedown); every other brush uses shift for its alt path.
    const isPolyGroup = this.inputs.brush.getValue().tool === SculptTools.POLYGROUP
    const pressure = this.getPressure(e)
    // Both drivers take LOCAL view3d px and already-resolved params, so the
    // parity test can feed them the same StrokeInput.
    const local = this.ctx!.view3d.getLocalMouse(e.x, e.y)
    const params = this.paramProvider!(pressure)
    return {
      ...params,
      x: local[0],
      y: local[1],
      pressure,
      tiltX      : e.tiltX,
      tiltY      : e.tiltY,
      twist      : twistE.twist ?? 0.0,
      invert     : this.getInvertFromEvent(e),
      useAltBrush: isPolyGroup ? e.ctrlKey : e.shiftKey,
      time       : util.time_ms(),
      pointerType: e.pointerType,
    }
  }

  /** Drain whatever dabs the driver has ready and apply them. */
  flushDriver(): void {
    if (!this.driver || !this.lastEvent) {
      return
    }
    const dabs = Array.from(this.driver.poll())
    if (dabs.length === 0) {
      return
    }
    for (const ps of dabs) {
      this.inputs.samples.push(ps)
    }
    this.drawDab(dabs[dabs.length - 1])
    this.apply()
  }

  /** Override to show where the latest dab lands. */
  drawDab(_ps: PaintSample): void {}

  on_pointermove(e: PointerEvent): void {
    this.lastEvent = e
    this.driver?.push(this.toStrokeInput(e))
  }

  on_pointerup(e: PointerEvent): void {
    this.lastEvent = e
    this.end()
  }

  on_keydown(e: KeyboardEvent): void {
    switch (e.keyCode) {
      case keymap['Escape']:
        this.end(true)
        break
      case keymap['Enter']:
      case keymap['Space']:
        this.end()
        break
    }
  }

  end(cancelled = false): void {
    if (cancelled) {
      this.driver?.reset()
    } else {
      this.driver?.end()
      this.flushDriver() // apply the trailing segment
    }

    // Drop the reference as well as the native object: the brush-cursor overlay
    // reads the driver of a stroke that is ending (sculptcore.ts drawBrush), and
    // calling a disposed NativeStrokeDriver hands C++ a null `this`.
    this.driver?.destroy?.()
    this.driver = undefined

    window.clearInterval(this.timer)
    this.timer = undefined

    const toolmode = this.ctx?.toolmode
    if (toolmode instanceof PaintToolModeBase) {
      // stop custom radius drawing for the brush circle
      toolmode._radius = undefined
    }

    super.end(cancelled)
  }
}

/**
 * Runs a tool right after a GPU stroke, while the stroke still waits for its last
 * readback. Registered as `globalThis.__gpuStrokeThenToolTest()` for
 * tests/integration/gpu_stroke_then_tool.test.ts.
 */

import {getAppState} from '@framework/api'
import {gpuStrokeHarness, maxAbsDiff} from './litemesh_gpubrush_test_support'
import {SculptPaintHandler, SculptPaintOp} from './sculptcore_ops'

export interface GpuStrokeThenToolResult {
  dispatches: number
  /** Calls that had closed the stroke's session when the tool started. */
  closedBefore: string[]
  /** How far the stroke alone moved the mesh. */
  strokeMoved: number
  /** How far the mesh is from one whose stroke had finished before the tool ran. */
  diff: number
  /** Undo steps in the log, against those of the same run with a wait in between. */
  steps: number
  stepsExpected: number
  /** How far the undo of the tool is from the mesh after the stroke, and that of the stroke
   * from the mesh before it. */
  undoToolDiff: number
  undoStrokeDiff: number
}

export interface GpuStrokeThenToolResults {
  subdivide: GpuStrokeThenToolResult
  stroke: GpuStrokeThenToolResult
  dragThenSubdivide: Pick<GpuStrokeThenToolResult, 'closedBefore' | 'strokeMoved' | 'diff' | 'undoStrokeDiff'>
  /** A press, a drag and a release that all came while an earlier stroke was finishing. */
  quickDrag: {
    closedBefore: string[]
    /** Whether the drag's stroke had started before its pointer was released. */
    startedEarly: boolean
    /** Whether the drag's stroke still runs once the toolstack is idle. */
    stillRuns: boolean
    /** Entries that the two strokes left on the toolstack. */
    entries: number
    moved: number
    undoDiff: number
  }
}

async function gpuStrokeThenToolTest(): Promise<GpuStrokeThenToolResults> {
  const {ctx, toolstack} = getAppState()
  const harness = await gpuStrokeHarness()
  const {coords} = harness
  const steps = () => SculptPaintOp.meshLog!.entryCount()

  // a new stroke casts its rays on the mesh as it is, so the runs share one stroke's samples
  const {tool: recorded} = await harness.stroke()
  await recorded.gpuCompletion
  await toolstack.undo()
  const replayStroke = (from = recorded) => {
    const op = new SculptPaintOp()
    op.inputs.brush.setValue(from.inputs.brush.getValue())
    op.inputs.symmetryAxes.setValue(from.inputs.symmetryAxes.getValue())
    op.inputs.samples.setValue(from.inputs.samples.getValue())
    return toolstack.execTool(ctx, op, undefined, {modal: false})
  }
  const subdivide = async () => {
    await ctx.api.execTool(ctx, 'litemesh.subdivide()')
  }

  const pointer = (type: string, x: number, y: number) => {
    const [w, h] = ctx.view3d.size!
    const [x0, y0] = ctx.view3d.pos!
    return new PointerEvent(type, {
      clientX    : x0 + x * w,
      clientY    : y0 + y * h,
      pointerId  : 1,
      pointerType: 'mouse',
      bubbles    : true,
    })
  }
  const dragAndRelease = () => {
    for (const x of [0.5, 0.53, 0.56, 0.6]) {
      window.dispatchEvent(pointer('pointermove', x, 0.5))
    }
    window.dispatchEvent(pointer('pointerup', 0.6, 0.5))
  }

  /** Subdivides right after a stroke made by a drag. */
  const dragThenSubdivide = async () => {
    const base = coords()
    const op = new SculptPaintOp()
    op.inputs.brush.setValue(recorded.inputs.brush.getValue())
    harness.takeClosed()
    const drag = toolstack.execTool(ctx, op, undefined, {
      handler: new SculptPaintHandler(pointer('pointerdown', 0.5, 0.5)),
    })
    dragAndRelease()
    await harness.untilFinishing()
    const closedBefore = harness.takeClosed()
    await Promise.all([drag, subdivide()])
    const got = coords()
    await toolstack.undo()
    const strokeMoved = maxAbsDiff(base, coords())
    await toolstack.undo()
    const undoStrokeDiff = maxAbsDiff(base, coords())

    await replayStroke(op)
    await (toolstack.headOp as SculptPaintOp).gpuCompletion
    await subdivide()
    const diff = maxAbsDiff(got, coords())
    await toolstack.undo()
    await toolstack.undo()
    return {closedBefore, strokeMoved, diff, undoStrokeDiff}
  }

  const strokeThen = async (runTool: () => Promise<unknown>): Promise<GpuStrokeThenToolResult> => {
    const base = coords()
    const stepsBase = steps()

    await replayStroke()
    await (toolstack.headOp as SculptPaintOp).gpuCompletion
    const stroked = coords()
    await runTool()
    await (toolstack.headOp as SculptPaintOp).gpuCompletion
    const expected = coords()
    const stepsExpected = steps() - stepsBase
    await toolstack.undo()
    await toolstack.undo()
    harness.takeClosed()

    const stroke = replayStroke()
    const strokeOp = await harness.untilFinishing()
    const dispatches = harness.dispatches()
    const closedBefore = harness.takeClosed()
    await Promise.all([stroke, runTool()])
    await strokeOp.gpuCompletion
    await (toolstack.headOp as SculptPaintOp).gpuCompletion

    const diff = maxAbsDiff(expected, coords())
    const stepsAfter = steps() - stepsBase
    await toolstack.undo()
    const undoToolDiff = maxAbsDiff(stroked, coords())
    await toolstack.undo()
    return {
      dispatches,
      closedBefore,
      strokeMoved: maxAbsDiff(base, stroked),
      diff,
      steps: stepsAfter,
      stepsExpected,
      undoToolDiff,
      undoStrokeDiff: maxAbsDiff(base, coords()),
    }
  }

  const quickDrag = async () => {
    const {scene, view3d} = ctx
    const [w, h] = view3d.size!
    const entries = toolstack.cur
    harness.takeClosed()
    const stroke = replayStroke()
    const strokeOp = await harness.untilFinishing()
    const closedBefore = harness.takeClosed()
    // the drag's stroke can run as soon as this one has finished
    const strokedCoords = strokeOp.gpuCompletion!.then(coords)

    scene.toolmode!.on_mousedown(pointer('pointerdown', 0.5, 0.5), 0.5 * w, 0.5 * h)
    const startedEarly = toolstack.gestureOf(toolstack.headOp!) !== undefined
    dragAndRelease()

    await stroke
    const stroked = await strokedCoords
    await toolstack.idle()
    const stillRuns = toolstack.activeHandler !== undefined
    const result = {closedBefore, startedEarly, stillRuns, entries: toolstack.cur - entries}
    toolstack.activeHandler?.end(true)
    await toolstack.idle()
    const moved = maxAbsDiff(stroked, coords())
    await toolstack.undo()
    return {...result, moved, undoDiff: maxAbsDiff(stroked, coords())}
  }

  try {
    await window.redraw_viewport_p(true)
    await ctx.api.execTool(ctx, 'litemesh.select_all(mode="ALL")')
    const stroke = await strokeThen(replayStroke)
    return {
      stroke,
      subdivide        : await strokeThen(subdivide),
      dragThenSubdivide: await dragThenSubdivide(),
      quickDrag        : await quickDrag(),
    }
  } finally {
    harness.restore()
  }
}

;(globalThis as {__gpuStrokeThenToolTest?: typeof gpuStrokeThenToolTest}).__gpuStrokeThenToolTest =
  gpuStrokeThenToolTest

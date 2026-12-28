/**
 * Running a tool while a GPU stroke still waits for its last readback. The tool must see
 * the stroke's result, and each of the two must keep its own undo step.
 *
 * Prerequisites (else self-skips, logged): a resolvable NW.js and the app bundle
 * (`pnpm build`); the native backend also needs its addon.
 */

import fs from 'node:fs'
import os from 'node:os'
import Path from 'node:path'
import {bootDump, REPO_ROOT, resolveNwjsExe} from './nwjs_boot'
import {backendTable, selectedBackends} from './split'

const BUNDLE = Path.join(REPO_ROOT, 'build', 'entry_point.js')
const NATIVE_ADDON = Path.join(REPO_ROOT, 'sculptcore', 'build', 'native-node', 'sculptcore_node.node')

interface ToolResult {
  dispatches: number
  closedBefore: string[]
  strokeMoved: number
  diff: number
  steps: number
  stepsExpected: number
  undoToolDiff: number
  undoStrokeDiff: number
}

interface ViewDragResult {
  moved: number
  startedEarly: boolean
  stillRuns: boolean
  diff: number
}

interface EvalResult {
  error?: string
  twoQuickDrags: {stillRuns: boolean; entries: number; moves: number[]; undoDiff: number}
  orbit: ViewDragResult
  pan: ViewDragResult
  zoom: ViewDragResult
  subdivide: ToolResult
  stroke: ToolResult
  dragThenSubdivide: Pick<ToolResult, 'closedBefore' | 'strokeMoved' | 'diff' | 'undoStrokeDiff'>
  quickDrag: {
    closedBefore: string[]
    startedEarly: boolean
    stillRuns: boolean
    entries: number
    moved: number
    undoDiff: number
  }
}

const EVAL = `(async () => {
  const r = {}
  globalThis.__evalTestResult = r

  try {
    Object.assign(r, await __gpuStrokeThenToolTest())
  } catch (error) {
    r.error = String((error && error.stack) || error)
  }
})()`

const nwExe = resolveNwjsExe()
const backends = selectedBackends(fs.existsSync(NATIVE_ADDON))
const canRun = nwExe !== undefined && fs.existsSync(BUNDLE) && backends.length > 0
if (!canRun) {
  // eslint-disable-next-line no-console
  console.warn('[gpu_stroke_then_tool] skipped: needs NW.js and the app bundle')
}

const describeRun = canRun ? describe : describe.skip

describeRun.each(backendTable(backends))('running a tool while a GPU stroke finishes (%s)', (backend) => {
  let result: EvalResult

  beforeAll(() => {
    const args = [
      '--app-storage-dir',
      fs.mkdtempSync(Path.join(os.tmpdir(), 'gpu_stroke_then_tool-')),
      '--headless',
      '--no-devtools',
      '--backend',
      backend,
      '--gen-scene',
      'litemesh-cube',
      '--scene-arg',
      'subdiv=16',
      '--eval',
      EVAL,
    ]
    const dump = bootDump(nwExe!, args, {tmpPrefix: 'gpu_stroke_then_tool-'}) as {evalResult?: EvalResult}
    if (dump.evalResult === undefined) {
      throw new Error('dump has no evalResult')
    }
    if (dump.evalResult.error) {
      throw new Error(dump.evalResult.error)
    }
    result = dump.evalResult
  }, 130000)

  test.each(['subdivide', 'stroke'] as const)('%s runs on the finished stroke', (name) => {
    const tool = result[name]
    expect(tool.dispatches).toBeGreaterThan(0)
    expect(tool.closedBefore).toEqual([])
    expect(tool.strokeMoved).toBeGreaterThan(1e-6)
    expect(tool.diff).toBeLessThan(1e-5)
  })

  test.each(['subdivide', 'stroke'] as const)('%s and the stroke undo one at a time', (name) => {
    const tool = result[name]
    expect(tool.steps).toBe(tool.stepsExpected)
    expect(tool.undoToolDiff).toBeLessThan(1e-5)
    expect(tool.undoStrokeDiff).toBe(0)
  })

  test('subdivide runs on the finished stroke of a drag', () => {
    const tool = result.dragThenSubdivide
    expect(tool.closedBefore).toEqual([])
    expect(tool.strokeMoved).toBeGreaterThan(1e-6)
    expect(tool.diff).toBeLessThan(1e-5)
    expect(tool.undoStrokeDiff).toBe(0)
  })

  test.each(['orbit', 'pan', 'zoom'] as const)('a quick %s moves the view and ends', (name) => {
    const drag = result[name]
    expect(drag.moved).toBeGreaterThan(1e-3)
    expect(drag.startedEarly).toBe(false)
    expect(drag.stillRuns).toBe(false)
    expect(drag.diff).toBeLessThan(1e-5)
  })

  test('two quick drags make two strokes, which undo one at a time', () => {
    const {stillRuns, entries, moves, undoDiff} = result.twoQuickDrags
    expect({stillRuns, entries, undoDiff}).toEqual({stillRuns: false, entries: 3, undoDiff: 0})
    expect(moves.map((move) => move > 1e-6)).toEqual([true, true, true])
  })

  test('a drag that ends before its stroke can start still makes its stroke', () => {
    const drag = result.quickDrag
    expect(drag.closedBefore).toEqual([])
    expect(drag.startedEarly).toBe(false)
    expect(drag.stillRuns).toBe(false)
    expect(drag.entries).toBe(2)
    expect(drag.moved).toBeGreaterThan(1e-6)
    expect(drag.undoDiff).toBe(0)
  })
})

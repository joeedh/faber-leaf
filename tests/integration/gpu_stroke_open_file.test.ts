/**
 * Opening a project while a GPU stroke still waits for its last readback. The stroke's
 * mesh and undo log are freed then, so the stroke must drop its session and write nothing.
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

interface EvalResult {
  error?: string
  dispatches: number
  closedBefore: string[]
  closedAfter: string[]
  stepsBefore: number
  stepsAfter: number
  openedMoved: number
  nextMoved: number
  nextUndoDiff: number
}

const EVAL = `(async () => {
  const r = {}
  globalThis.__evalTestResult = r

  try {
    Object.assign(r, await __gpuBrushOpenFileTest())
  } catch (error) {
    r.error = String((error && error.stack) || error)
  }
})()`

const nwExe = resolveNwjsExe()
const backends = selectedBackends(fs.existsSync(NATIVE_ADDON))
const canRun = nwExe !== undefined && fs.existsSync(BUNDLE) && backends.length > 0
if (!canRun) {
  // eslint-disable-next-line no-console
  console.warn('[gpu_stroke_open_file] skipped: needs NW.js and the app bundle')
}

const describeRun = canRun ? describe : describe.skip

describeRun.each(backendTable(backends))('opening a project while a GPU stroke finishes (%s)', (backend) => {
  let result: EvalResult

  beforeAll(() => {
    const args = [
      '--app-storage-dir',
      fs.mkdtempSync(Path.join(os.tmpdir(), 'gpu_stroke_open_file-')),
      '--headless',
      '--no-devtools',
      '--backend',
      backend,
      '--gen-scene',
      'litemesh-cube',
      '--scene-arg',
      'subdiv=32',
      '--eval',
      EVAL,
    ]
    const dump = bootDump(nwExe!, args, {tmpPrefix: 'gpu_stroke_open_file-'}) as {evalResult?: EvalResult}
    if (dump.evalResult === undefined) {
      throw new Error('dump has no evalResult')
    }
    if (dump.evalResult.error) {
      throw new Error(dump.evalResult.error)
    }
    result = dump.evalResult
  }, 130000)

  test('the project was opened before the readback landed', () => {
    expect(result.dispatches).toBeGreaterThan(0)
    expect(result.closedBefore).toEqual([])
  })

  test('the stroke frees its session once and writes nothing', () => {
    expect(result.closedAfter).toEqual(['free'])
    expect(result.stepsAfter).toBe(result.stepsBefore)
    expect(result.openedMoved).toBe(0)
  })

  test('a stroke in the opened project works, and so does its undo', () => {
    expect(result.nextMoved).toBeGreaterThan(1e-6)
    expect(result.nextUndoDiff).toBe(0)
  })
})

/**
 * Turning the litemesh addon off and on again keeps the engine that is loaded.
 * Meshes and the mesh log hold pointers into it, so a second engine would break
 * the undo of older strokes, and new strokes would do nothing.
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
  /** After each round of off and on: whether the engine is the one from startup. */
  sameEngine: boolean[]
  /** Sums of the squared vertex positions, in the order the steps ran. */
  strokes: number[]
  reloaded: number
  undone: number[]
  redone: number[]
  newStroke: number
  newStrokeUndone: number
}

const EVAL = `(async () => {
  const r = {sameEngine: [], strokes: [], undone: [], redone: []}
  globalThis.__evalTestResult = r

  try {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    // loading a file replaces the document
    const ctx = () => _appstate.ctx
    const stack = () => _appstate.toolstack

    const sum = () => {
      let total = 0
      for (const co of ctx().object.data.dumpVertCo().co) {
        total += co[0] * co[0] + co[1] * co[1] + co[2] * co[2]
      }
      return total
    }
    const sculptMode = () => {
      ctx().scene.switchToolMode('sculptcore')
      _sculptcoreStrokeTester.frameMeshInCamera()
    }
    const stroke = () =>
      _sculptcoreStrokeTester.runStroke({
        points       : [[0.48, 0.5], [0.52, 0.5]],
        radius       : 200,
        brushSettings: {strength: 1},
      })

    const engine = getWasm()
    sculptMode()
    r.strokes.push(sum())
    for (let i = 0; i < 2; i++) {
      await stroke()
      r.strokes.push(sum())
    }

    for (let i = 0; i < 2; i++) {
      for (const result of [_addons.disable('litemesh'), _addons.enable('litemesh')]) {
        if (!result.ok) {
          throw new Error(JSON.stringify(result))
        }
      }
      // a second engine would take this long to replace the first
      await sleep(4000)
      r.sameEngine.push(getWasm() === engine)
      // makes the meshes again, in the engine that is current
      _appstate.loadUndoFile(_appstate.createUndoFile())
    }
    r.reloaded = sum()

    for (let i = 0; i < 2; i++) {
      await stack().undo()
      r.undone.push(sum())
    }
    for (let i = 0; i < 2; i++) {
      await stack().redo()
      r.redone.push(sum())
    }

    sculptMode()
    await stroke()
    r.newStroke = sum()
    await stack().undo()
    r.newStrokeUndone = sum()
  } catch (error) {
    r.error = String((error && error.stack) || error)
  }
})()`

const nwExe = resolveNwjsExe()
const backends = selectedBackends(fs.existsSync(NATIVE_ADDON))
const canRun = nwExe !== undefined && fs.existsSync(BUNDLE) && backends.length > 0
if (!canRun) {
  // eslint-disable-next-line no-console
  console.warn('[litemesh_toggle] skipped: needs NW.js and the app bundle')
}

const describeRun = canRun ? describe : describe.skip

describeRun.each(backendTable(backends))('turning litemesh off and on twice (%s)', (backend) => {
  let result: EvalResult

  beforeAll(() => {
    const args = [
      '--app-storage-dir',
      fs.mkdtempSync(Path.join(os.tmpdir(), 'litemeshtoggle-')),
      '--headless',
      '--no-devtools',
      '--backend',
      backend,
      '--gen-scene',
      'litemesh-cube',
      '--eval',
      EVAL,
    ]
    const dump = bootDump(nwExe!, args, {tmpPrefix: 'litemeshtoggle-'}) as {evalResult?: EvalResult}
    if (dump.evalResult === undefined) {
      throw new Error('dump has no evalResult')
    }
    result = dump.evalResult
  }, 130000)

  test('the engine stays the one from startup', () => {
    expect(result.sameEngine).toEqual([true, true])
  })

  test('older strokes undo and redo', () => {
    const [start, first, second] = result.strokes
    expect(result.error).toBeUndefined()
    expect(new Set(result.strokes).size).toBe(3)
    expect(result.reloaded).toBeCloseTo(second, 6)
    expect(result.undone[0]).toBeCloseTo(first, 6)
    expect(result.undone[1]).toBeCloseTo(start, 6)
    expect(result.redone[0]).toBeCloseTo(first, 6)
    expect(result.redone[1]).toBeCloseTo(second, 6)
  })

  test('a new stroke changes the mesh and can be undone', () => {
    const second = result.strokes[2]
    expect(result.error).toBeUndefined()
    expect(Math.abs(result.newStroke - second)).toBeGreaterThan(1e-3)
    expect(result.newStrokeUndone).toBeCloseTo(second, 6)
  })
})

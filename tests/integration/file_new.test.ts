/**
 * File → New with no saved startup file drops the undo steps of the project that was
 * open, and leaves a tool stack that the new project's tools can use.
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
  /** Undo steps in the tool stack, and in the mesh log. */
  edited: {ops: number; steps: number}
  created: {ops: number; steps: number}
  /** Whether the replaced document's mesh still holds its C++ data. */
  oldMeshFreed: boolean
  /** Selected faces of the new mesh: when created, after an undo, after a tool, and after its undo. */
  selected: number[]
}

const EVAL = `(async () => {
  const r = {}
  globalThis.__evalTestResult = r

  try {
    const stack = () => _appstate.toolstack
    const ctx = () => _appstate.ctx
    const exec = (path) => ctx().api.execTool(ctx(), path)
    const selected = () => ctx().object.data.mesh.selectedCount(2)
    const state = () => ({ops: stack().length, steps: _testSculptcoreMeshLog().entryCount()})
    window.confirm = () => true

    ctx().scene.switchToolMode('sculptcore')
    await exec('litemesh.select_all(mode="ALL")')
    await exec('litemesh.subdivide()')
    r.edited = state()
    const old = ctx().object.data

    await exec('app.new()')
    await new Promise((resolve) => setTimeout(resolve, 500))
    r.created = state()
    r.oldMeshFreed = old !== ctx().object.data && !old.mesh
    r.selected = [selected()]
    await stack().undo()
    r.selected.push(selected())

    await exec('litemesh.select_all(mode="ALL")')
    r.selected.push(selected())
    await stack().undo()
    r.selected.push(selected())
  } catch (error) {
    r.error = String((error && error.stack) || error)
  }
})()`

const nwExe = resolveNwjsExe()
const backends = selectedBackends(fs.existsSync(NATIVE_ADDON))
const canRun = nwExe !== undefined && fs.existsSync(BUNDLE) && backends.length > 0
if (!canRun) {
  // eslint-disable-next-line no-console
  console.warn('[file_new] skipped: needs NW.js and the app bundle')
}

const describeRun = canRun ? describe : describe.skip

describeRun.each(backendTable(backends))('File → New without a startup file (%s)', (backend) => {
  let result: EvalResult

  beforeAll(() => {
    const args = [
      '--app-storage-dir',
      fs.mkdtempSync(Path.join(os.tmpdir(), 'file_new-')),
      '--headless',
      '--no-devtools',
      '--backend',
      backend,
      '--gen-scene',
      'litemesh-cube',
      '--scene-arg',
      'subdiv=4',
      '--eval',
      EVAL,
    ]
    const dump = bootDump(nwExe!, args, {tmpPrefix: 'file_new-'}) as {evalResult?: EvalResult}
    if (dump.evalResult === undefined) {
      throw new Error('dump has no evalResult')
    }
    if (dump.evalResult.error) {
      throw new Error(dump.evalResult.error)
    }
    result = dump.evalResult
  }, 130000)

  test('the undo steps of the project that was open are dropped', () => {
    expect(result.edited).toEqual({ops: 2, steps: 2})
    // a new log starts with one empty step
    expect(result.created).toEqual({ops: 0, steps: 1})
  })

  test('the mesh of the project that was open is freed', () => {
    expect(result.oldMeshFreed).toBe(true)
  })

  test('undo changes nothing until a tool has run, and then undoes that tool', () => {
    const [created, undone, edited, editUndone] = result.selected
    expect(undone).toBe(created)
    expect(edited).toBeGreaterThan(created)
    expect(editUndone).toBe(created)
  })
})

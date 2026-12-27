/**
 * Opening a project empties the mesh log, which holds the undo data of every mesh
 * tool, and leaves a log that the new project's tools can use.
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

interface LogState {
  steps: number
  bytes: number
  verts: number
}

interface EvalResult {
  error?: string
  /** After the tools ran and one was undone. */
  edited: LogState
  /** After the project was opened, before any tool ran in it. */
  opened: LogState
  /** In the opened project: after each tool, then after each undo and redo. */
  tools: LogState[]
  undone: LogState[]
  redone: LogState[]
}

const EVAL = `(async () => {
  const r = {tools: [], undone: [], redone: []}
  globalThis.__evalTestResult = r

  try {
    // opening a file replaces the toolstack and the document
    const stack = () => _appstate.toolstack
    const ctx = () => _appstate.ctx
    const exec = (path) => ctx().api.execTool(ctx(), path)
    const paths = ['litemesh.select_all(mode="ALL")', 'litemesh.subdivide()']

    const state = () => {
      const log = _testSculptcoreMeshLog()
      return {
        steps: log.entryCount(),
        bytes: log.totalMemSize(),
        verts: ctx().object.data.dumpVertCo().co.length,
      }
    }

    ctx().scene.switchToolMode('sculptcore')
    const file = _appstate.createFile({save_toolstack: false, save_screen: true, compress: false})

    for (const path of paths) {
      await exec(path)
    }
    // a step that waits for redo is dropped too
    await stack().undo()
    r.edited = state()

    _appstate.loadFile(file.slice(0))
    await new Promise((resolve) => setTimeout(resolve, 500))
    r.opened = state()

    for (const path of paths) {
      await exec(path)
      r.tools.push(state())
    }
    for (const path of paths) {
      await stack().undo()
      r.undone.push(state())
    }
    for (const path of paths) {
      await stack().redo()
      r.redone.push(state())
    }
  } catch (error) {
    r.error = String((error && error.stack) || error)
  }
})()`

const nwExe = resolveNwjsExe()
const backends = selectedBackends(fs.existsSync(NATIVE_ADDON))
const canRun = nwExe !== undefined && fs.existsSync(BUNDLE) && backends.length > 0
if (!canRun) {
  // eslint-disable-next-line no-console
  console.warn('[mesh_log_reset] skipped: needs NW.js and the app bundle')
}

const describeRun = canRun ? describe : describe.skip

describeRun.each(backendTable(backends))('the mesh log when a project is opened (%s)', (backend) => {
  let result: EvalResult

  beforeAll(() => {
    const args = [
      '--app-storage-dir',
      fs.mkdtempSync(Path.join(os.tmpdir(), 'meshlogreset-')),
      '--headless',
      '--no-devtools',
      '--backend',
      backend,
      '--gen-scene',
      'litemesh-cube',
      '--scene-arg',
      'subdiv=12',
      '--eval',
      EVAL,
    ]
    const dump = bootDump(nwExe!, args, {tmpPrefix: 'meshlogreset-'}) as {evalResult?: EvalResult}
    if (dump.evalResult === undefined) {
      throw new Error('dump has no evalResult')
    }
    if (dump.evalResult.error) {
      throw new Error(dump.evalResult.error)
    }
    result = dump.evalResult
  }, 130000)

  test('the steps of the project that was open are dropped', () => {
    const {edited, opened} = result
    expect(edited.steps).toBe(2)
    // a new log starts with one empty step
    expect(opened.steps).toBe(1)
    expect(opened.bytes).toBeLessThan(edited.bytes / 10)
    expect(opened.verts).toBe(edited.verts)
  })

  test('the opened project records, undoes and redoes its own steps', () => {
    const {opened, tools, undone, redone} = result
    const verts = (states: LogState[]) => states.map((state) => state.verts)

    expect(tools[1].steps).toBeGreaterThan(opened.steps)
    expect(tools[1].verts).toBeGreaterThan(opened.verts)
    expect(verts(undone)).toEqual([opened.verts, opened.verts])
    expect(verts(redone)).toEqual(verts(tools))
  })
})

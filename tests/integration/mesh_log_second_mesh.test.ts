/**
 * All meshes of an app session share one mesh log. Editing a mesh after another
 * one was edited, or freed, has to work the same as editing the first one, in one
 * project and after a second project is opened.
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

/** The active mesh's vertex count and how many vertices are selected. */
type Counts = [verts: number, selected: number]

interface EvalResult {
  error?: string
  /** One list per mesh: at the start, then after each tool, undo and redo. */
  rounds: Counts[][]
}

const EVAL = `(async () => {
  const r = {rounds: []}
  globalThis.__evalTestResult = r

  try {
    // opening a file replaces the toolstack and the document
    const stack = () => _appstate.toolstack
    const ctx = () => _appstate.ctx
    const exec = (path) => ctx().api.execTool(ctx(), path)
    const tools = ['litemesh.select_all(mode="ALL")', 'litemesh.subdivide()', 'litemesh.reorder_locality()']

    const round = async () => {
      const counts = []
      const note = () => {
        const {data} = ctx().object
        counts.push([data.dumpVertCo().co.length, data.mesh.selectedCount(0)])
      }
      r.rounds.push(counts)

      note()
      for (const path of tools) {
        await exec(path)
        note()
      }
      for (const action of ['undo', 'redo', 'undo']) {
        for (const path of tools) {
          await stack()[action]()
          note()
        }
      }
    }

    ctx().scene.switchToolMode('sculptcore')
    const file = _appstate.createFile({save_toolstack: false, save_screen: true, compress: false})
    await round()

    // undoing the add frees the mesh, and the next one can get its address
    for (let i = 0; i < 2; i++) {
      await exec('litemesh.add_cube(goalFaces=1500)')
      await round()
      await stack().undo()
    }

    for (let i = 0; i < 2; i++) {
      _appstate.loadFile(file.slice(0))
      await new Promise((resolve) => setTimeout(resolve, 500))
      await round()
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
  console.warn('[mesh_log_second_mesh] skipped: needs NW.js and the app bundle')
}

const describeRun = canRun ? describe : describe.skip

describeRun.each(backendTable(backends))('mesh tools on a second mesh (%s)', (backend) => {
  let rounds: Counts[][]

  beforeAll(() => {
    const args = [
      '--app-storage-dir',
      fs.mkdtempSync(Path.join(os.tmpdir(), 'meshlog-')),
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
    const dump = bootDump(nwExe!, args, {tmpPrefix: 'meshlog-'}) as {evalResult?: EvalResult}
    if (dump.evalResult === undefined) {
      throw new Error('dump has no evalResult')
    }
    if (dump.evalResult.error) {
      throw new Error(dump.evalResult.error)
    }
    rounds = dump.evalResult.rounds
  }, 130000)

  test('undo and redo give back the same mesh at every step', () => {
    expect(rounds).toHaveLength(5)
    for (const counts of rounds) {
      const [start, select, subdivide, reorder] = counts
      const undone = [subdivide, select, start]

      expect(select).toEqual([start[0], start[0]])
      expect(subdivide[0]).toBeGreaterThan(start[0])
      expect(counts.slice(4)).toEqual([...undone, select, subdivide, reorder, ...undone])
    }
  })

  test('a later mesh gives the same counts as the first one like it', () => {
    const [first, cube, nextCube, reopened, reopenedAgain] = rounds
    expect(nextCube).toEqual(cube)
    expect(reopened).toEqual(first)
    expect(reopenedAgain).toEqual(first)
  })
})

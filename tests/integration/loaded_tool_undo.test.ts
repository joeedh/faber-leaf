/**
 * Undo, redo and replay of tools that were loaded with their project. A file
 * holds a tool's inputs but not what the tool needs to undo itself, so undo has
 * to be refused with a reason. Redo has to run the tool again, also for a tool
 * that normally redoes from the mesh log.
 *
 * Prerequisites (else self-skips, logged): a resolvable NW.js and the app bundle
 * (`pnpm build`). Backend-agnostic, so it runs once, in the wasm pass.
 */

import fs from 'node:fs'
import os from 'node:os'
import Path from 'node:path'
import {bootDump, REPO_ROOT, resolveNwjsExe} from './nwjs_boot'
import {isDefaultBackendPass} from './split'

const BUNDLE = Path.join(REPO_ROOT, 'build', 'entry_point.js')

/** The stack and the document at one moment. */
interface Snapshot {
  tools: string[]
  cur: number
  materials: string
  /** Sum of the squared vertex positions. */
  mesh: number
  verts: number
  selected: number
  /** What the step before the snapshot threw. */
  error: string | null
}

interface EvalResult {
  error?: string
  steps: Record<string, Snapshot>
}

/** The tools of the mesh tool project, which redo from the mesh log. */
const MESH_TOOLS = ['select_all(mode="ALL")', 'subdivide()', 'reorder_locality()']

/** An app session: helpers, then `steps`, which record snapshots by name. */
function session(dir: string, steps: string): string {
  return `(async () => {
  const r = {steps: {}}
  globalThis.__evalTestResult = r

  try {
    const nodefs = require('fs')
    const pathOf = (name) => require('path').join(${JSON.stringify(dir)}, name)
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    // loading a file replaces the toolstack and the document
    const stack = () => _appstate.toolstack
    const ctx = () => _appstate.ctx
    const exec = (path) => ctx().api.execTool(ctx(), path)

    const step = async (name, run) => {
      let error = null
      try {
        await run()
      } catch (e) {
        error = e.name + ': ' + e.message
      }
      await sleep(200)
      const data = ctx().object.data
      const coords = data.dumpVertCo().co
      let mesh = 0
      for (const co of coords) {
        mesh += co[0] * co[0] + co[1] * co[1] + co[2] * co[2]
      }
      r.steps[name] = {
        tools    : Array.from(stack()).map((tool) => tool.constructor.name),
        cur      : stack().cur,
        materials: Array.from(ctx().datalib.material).map((block) => block.name).join(','),
        mesh,
        verts    : coords.length,
        selected : data.mesh.selectedCount(0),
        error,
      }
    }
    const createFile = (save_toolstack) =>
      _appstate.createFile({save_toolstack, save_screen: true, compress: false})
    const save = (name) => nodefs.writeFileSync(pathOf(name), Buffer.from(new Uint8Array(createFile(true))))
    const load = (name) => {
      const file = nodefs.readFileSync(pathOf(name))
      _appstate.loadFile(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength))
    }
    const meshTools = ${JSON.stringify(MESH_TOOLS)}

    ${steps}
  } catch (error) {
    r.error = String((error && error.stack) || error)
  }
})()`
}

/** Makes the edits and saves the projects. */
const RECORD = `
    ctx().scene.switchToolMode('sculptcore')
    _sculptcoreStrokeTester.frameMeshInCamera()
    // a stack starts with the file it was made on, which replay goes back to
    _appstate.loadFile(createFile(false))
    await sleep(500)

    await step('start', () => {})
    await step('material', () => exec('material.new()'))
    await step('stroke', () =>
      _sculptcoreStrokeTester.runStroke({
        points       : [[0.42, 0.5], [0.5, 0.5], [0.58, 0.5]],
        radius       : 150,
        brushSettings: {strength: 1},
      })
    )
    save('applied.wproj')
    await step('stroke undone', () => stack().undo())
    save('undone.wproj')
    await stack().undo()

    for (const path of meshTools) {
      await step(path, () => exec('litemesh.' + path))
    }
    for (const path of meshTools) {
      await stack().undo()
    }
    save('mesh_tools.wproj')`

const OPEN_APPLIED = `
    await step('applied: loaded', () => load('applied.wproj'))
    await step('applied: undo', () => stack().undo())
    await step('applied: rerun', () => stack().rerun(stack().headOp))
    await step('applied: replay', () => ctx().replay(() => true))
    await step('applied: undo after replay', () => stack().undo())`

const OPEN_UNDONE = `
    await step('undone: loaded', () => load('undone.wproj'))
    await step('undone: undo', () => stack().undo())
    await step('undone: redo', () => stack().redo())
    await step('undone: undo after redo', () => stack().undo())

    await step('merge: loaded', () => load('undone.wproj'))
    await step('merge: same tool', () =>
      ctx().api.execOrRedo(ctx(), ctx().api.createTool(ctx(), 'material.new()'))
    )
    await step('merge: undo', () => stack().undo())`

const OPEN_MESH_TOOLS = `
    await step('mesh tools: loaded', () => load('mesh_tools.wproj'))
    for (const path of meshTools) {
      await step('mesh tools: redo ' + path, () => stack().redo())
    }
    for (const path of meshTools) {
      await step('mesh tools: undo ' + path, () => stack().undo())
    }
    for (const path of meshTools) {
      await step('mesh tools: second redo ' + path, () => stack().redo())
    }`

const nwExe = resolveNwjsExe()
const canRun = isDefaultBackendPass() && nwExe !== undefined && fs.existsSync(BUNDLE)
if (!canRun && isDefaultBackendPass()) {
  // eslint-disable-next-line no-console
  console.warn('[loaded_tool_undo] skipped: needs NW.js and the app bundle')
}

const describeRun = canRun ? describe : describe.skip

describeRun('undo and redo of tools loaded with their project', () => {
  const steps: Record<string, Snapshot> = {}
  const REFUSED = 'ToolRefusedError: This step was made before the project was opened, so it cannot be undone'

  beforeAll(() => {
    const dir = fs.mkdtempSync(Path.join(os.tmpdir(), 'loadedundo-'))

    // each project is opened in an app of its own, as after a restart
    for (const code of [RECORD, OPEN_APPLIED, OPEN_UNDONE, OPEN_MESH_TOOLS]) {
      const args = [
        '--app-storage-dir',
        Path.join(dir, 'storage'),
        '--headless',
        '--no-devtools',
        '--backend',
        'wasm',
        '--gen-scene',
        'litemesh-cube',
        '--scene-arg',
        'subdiv=24',
        '--eval',
        session(dir, code),
      ]
      const dump = bootDump(nwExe!, args, {tmpPrefix: 'loadedundo-'}) as {evalResult?: EvalResult}
      if (dump.evalResult === undefined) {
        throw new Error('dump has no evalResult')
      }
      if (dump.evalResult.error) {
        throw new Error(dump.evalResult.error)
      }
      Object.assign(steps, dump.evalResult.steps)
    }
  }, 480000)

  test('the tools change the document, and undo works before the project is saved', () => {
    expect(steps.stroke.tools).toEqual(['RootLoadFileOp', 'MakeMaterialOp', 'SculptPaintOp'])
    expect(steps.material.materials).not.toBe(steps.start.materials)
    expect(Math.abs(steps.stroke.mesh - steps.start.mesh)).toBeGreaterThan(0.001)
    expect(steps['stroke undone'].mesh).toBeCloseTo(steps.start.mesh, 6)
  })

  test.each(['undo', 'rerun'])('%s of a loaded stroke is refused and changes nothing', (action) => {
    expect(steps[`applied: ${action}`]).toEqual({...steps['applied: loaded'], error: REFUSED})
  })

  test('replay runs the loaded tools, which can be undone after that', () => {
    expect(steps['applied: replay']).toMatchObject({error: null, cur: 2})
    expect(steps['applied: replay'].mesh).toBeCloseTo(steps.stroke.mesh, 4)
    expect(steps['applied: undo after replay']).toMatchObject({error: null, cur: 1})
    expect(steps['applied: undo after replay'].mesh).toBeCloseTo(steps.start.mesh, 4)
  })

  test('undo of a loaded tool with an undo snapshot is refused as well', () => {
    expect(steps['undone: undo']).toEqual({...steps['undone: loaded'], error: REFUSED})
  })

  test('redo of a loaded stroke runs it again, and it can be undone after that', () => {
    expect(steps['undone: redo']).toMatchObject({error: null, cur: 2})
    expect(steps['undone: redo'].mesh).toBeCloseTo(steps.stroke.mesh, 4)
    expect(steps['undone: undo after redo']).toMatchObject({error: null, cur: 1})
    expect(steps['undone: undo after redo'].mesh).toBeCloseTo(steps.start.mesh, 4)
  })

  test('redo of loaded mesh tools runs them again, and undo and redo work after that', () => {
    const at = (name: string) => {
      const {cur, verts, selected, error} = steps[name]
      return {cur, verts, selected, error}
    }
    const [select, subdivide, reorder] = MESH_TOOLS

    expect(at(select).selected).toBeGreaterThan(at('start').selected)
    expect(at(subdivide).verts).toBeGreaterThan(at(select).verts)
    expect(at('mesh tools: loaded')).toEqual(at('start'))
    for (const path of MESH_TOOLS) {
      expect(at(`mesh tools: redo ${path}`)).toEqual(at(path))
      expect(at(`mesh tools: second redo ${path}`)).toEqual(at(path))
    }
    // the three undos go back past the reorder, the subdivision and the selection
    expect(at(`mesh tools: undo ${select}`)).toEqual(at(subdivide))
    expect(at(`mesh tools: undo ${subdivide}`)).toEqual(at(select))
    expect(at(`mesh tools: undo ${reorder}`)).toEqual(at('start'))
  })

  test('an edit that would merge into a loaded step becomes a step of its own', () => {
    const {tools, cur, materials, error} = steps['merge: same tool']
    expect({tools, cur, error}).toEqual({
      tools: ['RootLoadFileOp', 'MakeMaterialOp', 'MakeMaterialOp'],
      cur  : 2,
      error: null,
    })
    expect(materials).not.toBe(steps['merge: loaded'].materials)
    expect(steps['merge: undo']).toMatchObject({cur: 1, materials: steps['merge: loaded'].materials, error: null})
  })
})

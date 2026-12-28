/**
 * What a tool keeps of the gesture that ran it. A selection made with the pointer has to
 * redo after its project is opened again, also from another view, and a stroke has to run
 * again with the settings it was made with. The loop cut preview is checked here as well.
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

/** The selected vertices, edges and faces. */
type Selection = number[][]

interface EvalResult {
  error?: string
  selections: Record<string, Selection>
  /** Sum of the squared vertex positions. */
  meshes: Record<string, number>
  /** How many vertices a stroke moved. */
  moved: Record<string, number>
  /** Whether the engine's brush culled backfaces, by stroke. */
  culls: Record<string, boolean>
  /** The ends of the preview's lines, in the space of the object. */
  preview: number[][]
}

/** An app session: helpers, then `steps`, which fill in the result. */
function session(dir: string, steps: string): string {
  return `(async () => {
  const r = {selections: {}, meshes: {}, moved: {}, culls: {}, preview: []}
  globalThis.__evalTestResult = r

  try {
    const nodefs = require('fs')
    const pathOf = (name) => require('path').join(${JSON.stringify(dir)}, name)
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    // loading a file replaces the toolstack and the document
    const stack = () => _appstate.toolstack
    const ctx = () => _appstate.ctx
    const exec = (path) => ctx().toolstack.execTool(ctx(), ctx().api.createTool(ctx(), path))
    const save = (name) => {
      const file = _appstate.createFile({save_toolstack: true, save_screen: true, compress: false})
      nodefs.writeFileSync(pathOf(name), Buffer.from(new Uint8Array(file)))
    }
    const load = async (name) => {
      const file = nodefs.readFileSync(pathOf(name))
      _appstate.loadFile(file.buffer.slice(file.byteOffset, file.byteOffset + file.byteLength))
      await sleep(500)
    }

    /** x and y are fractions of the view */
    const pointer = (type, x, y, init) => {
      const {view3d} = ctx()
      view3d.dispatchEvent(
        new PointerEvent(type, {
          clientX    : view3d.pos[0] + x * view3d.size[0],
          clientY    : view3d.pos[1] + y * view3d.size[1],
          pointerId  : 1,
          pointerType: 'mouse',
          bubbles    : true,
          composed   : true,
          ...init,
        })
      )
    }
    const click = (x, y, init) => {
      pointer('pointerdown', x, y, init)
      pointer('pointerup', x, y, init)
    }
    const drag = (points, init) => {
      pointer('pointerdown', ...points[0], init)
      for (const point of points) {
        pointer('pointermove', ...point, init)
      }
      pointer('pointerup', ...points.at(-1), init)
    }
    const rightClick = async () => {
      click(0.5, 0.5, {button: 2})
      await sleep(200)
    }
    const lookFromElsewhere = () => {
      const cam = ctx().view3d.activeCamera
      cam.pos.loadXYZ(-15, 22, -9)
      cam.regen_mats()
    }

    const selected = () => {
      const {mesh} = ctx().object.data
      const count = ctx().object.data.dumpVertCo().co.length * 3
      return [0, 1, 2].map((domain) =>
        Array.from({length: count}, (_, i) => i).filter((i) => mesh.elemSelected(domain, i))
      )
    }
    const leaf = () => _addons.getAddonAPI('leafmesh').exports.leafmesh
    const leafSelected = () => {
      const {Domain, listSelected} = leaf()
      return [Domain.VERT, Domain.EDGE, Domain.FACE].map((domain) => listSelected(ctx().object.data.mesh, domain))
    }
    const meshSum = () =>
      ctx().object.data.dumpVertCo().co.reduce((sum, co) => sum + co[0] ** 2 + co[1] ** 2 + co[2] ** 2, 0)

    ${steps}
  } catch (error) {
    r.error = String((error && error.stack) || error)
  }
})()`
}

/** The cube's half-extent, which its flat sides give the preview to lie on. */
const SIZE = 6

const LOOP_CUT = `
    ctx().scene.switchToolMode('boxmodel')
    const {object} = ctx()
    object.location.loadXYZ(3, -2, 1)
    object.rotationEuler.loadXYZ(0.3, 0.5, 0.2)
    object.scale.loadXYZ(1.5, 1, 0.75)
    object.graphUpdate()
    await sleep(200)
    _sculptcoreStrokeTester.frameMeshInCamera()

    await exec('litemesh.loop_cut()')
    pointer('pointermove', 0.5, 0.5)
    const matrix = object.outputs.matrix.getValue()
    const inverse = new matrix.constructor(matrix)
    inverse.invert()
    for (const {v1, v2} of ctx().view3d.drawlines) {
      for (const v of [v1, v2]) {
        const local = new object.location.constructor(v)
        local.multVecMatrix(inverse)
        r.preview.push([local[0], local[1], local[2]])
      }
    }
    await rightClick()`

const SELECT = `
    ${LOOP_CUT}

    const {toolmode} = ctx()
    toolmode.boxModelSelMode = 3
    await exec('litemesh.select_nearest()')
    click(0.45, 0.4)
    await sleep(200)
    r.selections.start = selected()

    await exec('litemesh.select_circle()')
    drag([[0.45, 0.5], [0.5, 0.52], [0.55, 0.5]])
    drag([[0.5, 0.52]], {shiftKey: true})
    await rightClick()
    r.selections.circle = selected()
    await stack().undo()
    await stack().redo()
    r.selections['circle, redone'] = selected()

    await exec('litemesh.select_path()')
    click(0.6, 0.6)
    click(0.4, 0.62)
    await rightClick()
    r.selections.path = selected()

    await stack().undo()
    await stack().undo()
    r.selections.undone = selected()
    save('select.wproj')

    // as if saved by a version whose circle select had no stamps
    delete [...stack()].find((tool) => tool.inputs.stamps).inputs.stamps
    save('old.wproj')`

const REDO_SELECT = `
    await load('select.wproj')
    lookFromElsewhere()
    ctx().toolmode.boxModelSelMode = 4
    r.selections['loaded'] = selected()
    await stack().redo()
    r.selections['circle, reopened'] = selected()
    await stack().redo()
    r.selections['path, reopened'] = selected()
    await stack().undo()
    r.selections['path, reopened and undone'] = selected()

    await load('old.wproj')
    await stack().redo()
    r.selections['old circle, reopened'] = selected()`

const LEAF_SELECT = `
    _addons.enable('leafmesh')
    const data = new (leaf().LeafMeshData)()
    leaf().makeCube(data.mesh, SIZE)
    ctx().datalib.add(data)
    ctx().object.data = data
    data.lib_addUser(ctx().object)
    ctx().object.graphUpdate()
    ctx().scene.switchToolMode('leafmesh')
    await sleep(500)
    _sculptcoreStrokeTester.frameMeshInCamera()

    ctx().toolmode.leafMeshSelMode = 7
    ctx().toolmode.selectRadius = 120
    await exec('leafmesh.select_circle()')
    drag([[0.3, 0.5], [0.5, 0.5], [0.7, 0.5], [0.5, 0.3], [0.5, 0.7]])
    drag([[0.7, 0.5]], {shiftKey: true})
    await rightClick()
    r.selections['leaf circle'] = leafSelected()
    await stack().undo()
    r.selections['leaf undone'] = leafSelected()
    save('leaf.wproj')`.replace('SIZE', String(SIZE))

const REDO_LEAF_SELECT = `
    _addons.enable('leafmesh')
    await load('leaf.wproj')
    lookFromElsewhere()
    ctx().toolmode.leafMeshSelMode = 1
    await stack().redo()
    r.selections['leaf circle, reopened'] = leafSelected()`

const STROKE = `
    ctx().scene.switchToolMode('sculptcore')
    _sculptcoreStrokeTester.frameMeshInCamera()
    const record = (name) => {
      r.meshes[name] = meshSum()
      const {wasmBrush} = stack().headOp ?? {}
      if (wasmBrush) {
        r.culls[name] = wasmBrush.cull_backfaces
      }
    }

    record('start')
    for (const cull of [true, false]) {
      ctx().toolmode.sceneCullBackfaces = cull
      const before = ctx().object.data.dumpVertCo().co.map((co) => [...co])
      await _sculptcoreStrokeTester.runStroke({
        points: [[0.48, 0.5], [0.52, 0.5]], radius: 1000, brushSettings: {strength: 1}
      })
      record(cull ? 'culled' : 'not culled')
      const {co: after} = ctx().object.data.dumpVertCo()
      r.moved[cull ? 'culled' : 'not culled'] = before.filter((co, i) =>
        co.some((value, axis) => Math.abs(value - after[i][axis]) > 0.0001)
      ).length
      ctx().toolmode.sceneCullBackfaces = !cull
      await stack().rerun(stack().headOp)
      record(cull ? 'culled, rerun' : 'not culled, rerun')
    }
    await stack().undo()
    await stack().undo()
    save('stroke.wproj')`

const REDO_STROKE = `
    await load('stroke.wproj')
    for (const cull of [true, false]) {
      ctx().toolmode.sceneCullBackfaces = !cull
      await stack().redo()
      const name = cull ? 'culled, reopened' : 'not culled, reopened'
      r.meshes[name] = meshSum()
      r.culls[name] = stack().headOp.wasmBrush.cull_backfaces
    }`

const nwExe = resolveNwjsExe()
const canRun = isDefaultBackendPass() && nwExe !== undefined && fs.existsSync(BUNDLE)
if (!canRun && isDefaultBackendPass()) {
  // eslint-disable-next-line no-console
  console.warn('[gesture_replay] skipped: needs NW.js and the app bundle')
}

const describeRun = canRun ? describe : describe.skip

/** Runs each session in an app of its own, as after a restart. */
function runSessions(sessions: string[], sphere: number): EvalResult {
  const dir = fs.mkdtempSync(Path.join(os.tmpdir(), 'gesturereplay-'))
  const all: EvalResult = {selections: {}, meshes: {}, moved: {}, culls: {}, preview: []}

  for (const code of sessions) {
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
      'subdiv=12',
      '--scene-arg',
      `size=${SIZE}`,
      '--scene-arg',
      `sphere=${sphere}`,
      '--eval',
      session(dir, code),
    ]
    const {evalResult} = bootDump(nwExe!, args, {tmpPrefix: 'gesturereplay-'}) as {evalResult?: EvalResult}
    if (evalResult === undefined) {
      throw new Error('dump has no evalResult')
    }
    if (evalResult.error) {
      throw new Error(evalResult.error)
    }
    Object.assign(all.selections, evalResult.selections)
    Object.assign(all.meshes, evalResult.meshes)
    Object.assign(all.moved, evalResult.moved)
    Object.assign(all.culls, evalResult.culls)
    all.preview.push(...evalResult.preview)
  }
  return all
}

const count = (selection: Selection) => selection.reduce((sum, domain) => sum + domain.length, 0)

describeRun('box modeling gestures on a moved, rotated and scaled object', () => {
  let r: EvalResult

  beforeAll(() => {
    r = runSessions([SELECT, REDO_SELECT], 0)
  }, 250000)

  test('the loop cut preview lies on the object', () => {
    expect(r.preview.length).toBeGreaterThan(0)
    const half = Math.max(...r.preview.flat().map(Math.abs))
    for (const point of r.preview) {
      // every point of a cube's surface is on one of its sides
      expect(Math.max(...point.map(Math.abs))).toBeCloseTo(half, 3)
    }
    expect(half).toBeLessThanOrEqual(SIZE + 0.001)
  })

  test('the gestures select, and redo from the log', () => {
    expect(count(r.selections.start)).toBe(1)
    expect(count(r.selections.circle)).toBeGreaterThan(count(r.selections.start))
    expect(count(r.selections.path)).toBeGreaterThan(count(r.selections.circle))
    expect(r.selections['circle, redone']).toEqual(r.selections.circle)
    expect(r.selections.undone).toEqual(r.selections.start)
  })

  test('a circle selection redoes in a reopened project, seen from elsewhere', () => {
    expect(r.selections.loaded).toEqual(r.selections.start)
    expect(r.selections['circle, reopened']).toEqual(r.selections.circle)
  })

  test('a path selection redoes in a reopened project, from the vertex it started at', () => {
    expect(r.selections['path, reopened']).toEqual(r.selections.path)
    expect(r.selections['path, reopened and undone']).toEqual(r.selections.circle)
  })

  test('a circle selection saved without its stamps redoes as nothing', () => {
    expect(r.selections['old circle, reopened']).toEqual(r.selections.start)
  })
})

describeRun('circle selection of a LeafMesh', () => {
  test('redoes in a reopened project, seen from elsewhere', () => {
    const {selections} = runSessions([LEAF_SELECT, REDO_LEAF_SELECT], 0)
    expect(count(selections['leaf circle'])).toBeGreaterThan(0)
    expect(count(selections['leaf undone'])).toBe(0)
    expect(selections['leaf circle, reopened']).toEqual(selections['leaf circle'])
  }, 250000)
})

describeRun('a stroke whose brush shares the backface culling of the toolmode', () => {
  let r: EvalResult

  beforeAll(() => {
    r = runSessions([STROKE, REDO_STROKE], 1)
  }, 250000)

  test('culls as the toolmode says', () => {
    expect(r.culls.culled).toBe(true)
    expect(r.culls['not culled']).toBe(false)
    // the brush covers the whole sphere, and only half of it faces the view
    expect(r.moved.culled).toBeGreaterThan(0)
    expect(r.moved.culled).toBeLessThan(r.moved['not culled'] * 0.6)
  })

  test.each(['rerun', 'reopened'])('%s after the setting changed, it keeps the setting it was made with', (how) => {
    expect(r.culls[`culled, ${how}`]).toBe(true)
    expect(r.culls[`not culled, ${how}`]).toBe(false)
    expect(r.meshes[`culled, ${how}`]).toBeCloseTo(r.meshes.culled, 3)
    expect(r.meshes[`not culled, ${how}`]).toBeCloseTo(r.meshes['not culled'], 3)
  })
})

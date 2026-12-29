/**
 * Undo across a reload of the scene. The default tool undo writes the scene to
 * a buffer and reads it back, which makes every mesh again. The undo steps that
 * are older than that have to fit the new meshes.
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
  /** The mesh after each step, by the name of the scenario. */
  runs: Record<string, number[][]>
  /** A sum over the litemesh's UVs after each step. */
  uvs: number[]
  /** The same around a UV edit and then a stroke that changes the topology. */
  uvsAndStroke: number[]
  /** The same as `runs` for a leafmesh, with a sum over its UVs and the selected vertex count. */
  leaf: number[][]
}

const EVAL = `(async () => {
  const r = {runs: {}}
  globalThis.__evalTestResult = r

  try {
    // loading a file replaces the document
    const ctx = () => _appstate.ctx
    const stack = () => _appstate.toolstack
    const exec = (path) => ctx().api.execTool(ctx(), path)
    const reload = () => _appstate.loadUndoFile(_appstate.createUndoFile())

    // the vertex count, and a sum that depends on which vertex is where
    const look = () => {
      const [mesh] = ctx().datalib.litemesh
      const coords = mesh.dumpVertCo().co
      let sum = 0
      for (let i = 0; i < coords.length; i++) {
        const [x, y, z] = coords[i]
        sum += (1 + (i % 97)) * (x + 2 * y + 3 * z)
      }
      return [coords.length, sum]
    }
    const run = async (name, steps) => {
      r.runs[name] = [look()]
      for (const step of steps) {
        await step()
        r.runs[name].push(look())
      }
    }

    const undo = () => stack().undo()
    const redo = () => stack().redo()
    const undoReloaded = () => (reload(), undo())
    const redoReloaded = () => (reload(), redo())
    const addLight = () => exec('light.new()')
    const symmetrize = () => exec('litemesh.symmetrize()')
    const move = () => {
      const tool = ctx().api.createTool(ctx(), "view3d.translate(selmask='GEOM')")
      tool.inputs.value.setValue([1, 0, 0])
      return stack().execTool(ctx(), tool, undefined, {modal: false})
    }
    const dyntopoStroke = (y) => () =>
      _sculptcoreStrokeTester.runStroke({
        points       : [[0.45, y], [0.55, y]],
        radius       : 150,
        dyntopo      : {edgeSizePercent: 8},
        brushSettings: {strength: 1},
      })

    ctx().scene.switchToolMode('sculptcore')
    _sculptcoreStrokeTester.frameMeshInCamera()

    await run('strokes', [dyntopoStroke(0.45), dyntopoStroke(0.55)])
    // the first undo of a stroke over an older one is slightly off, also without a reload
    for (const step of [undo, undo, redo, redo]) {
      await step()
    }
    await run('strokes, reload', [undoReloaded, undoReloaded, redoReloaded, redoReloaded])
    await run('light', [addLight, undo, undo, undo, redo, redo])
    await run('symmetrize', [symmetrize, undo, undo, undo, redo, redo])

    await exec('litemesh.select_all(mode="ALL")')
    await run('move', [move, addLight, undo, undo, redo, undo])

    const resetUVs = () => exec('uveditor.reset_uvs()')
    const lookUVs = () => {
      const [mesh] = ctx().datalib.litemesh
      const source = _framework.api.uvSourceFor(mesh)
      const uvs = source.getUVs(0, source.listUVElements(0))
      return uvs.reduce((sum, uv, i) => sum + (1 + (i % 97)) * uv, 0)
    }
    await exec('litemesh.generate_uv()')
    r.uvs = [lookUVs()]
    for (const step of [resetUVs, addLight, undo, undo, redo]) {
      await step()
      r.uvs.push(lookUVs())
    }

    await undo()
    r.uvsAndStroke = [lookUVs()]
    const steps = [resetUVs, dyntopoStroke(0.5), undo, undo, redo, redo, undoReloaded, undoReloaded, redoReloaded]
    for (const step of steps) {
      await step()
      r.uvsAndStroke.push(lookUVs())
    }

    // a leafmesh grid with a gap in its vertex numbers
    const enabled = await _addons.enable('leafmesh')
    if (!enabled.ok) {
      throw new Error(JSON.stringify(enabled))
    }
    const {DataBlock, SceneObject} = _framework.api
    const leaf = new (DataBlock.getClass('leafmesh'))()
    const grid = []
    for (let i = 0; i < 25; i++) {
      grid.push(leaf.mesh.makeVert([i % 5, Math.floor(i / 5), 0]))
    }
    for (let i = 0; i < 20; i++) {
      if (i % 5 < 4) {
        leaf.mesh.makeFace([[grid[i], grid[i + 1], grid[i + 6], grid[i + 5]]])
      }
    }
    leaf.mesh.killVert(grid[7])
    leaf.mesh.attrs.add(2, 'uv', 1)

    const ob = new SceneObject(leaf)
    ctx().datalib.add(leaf)
    ctx().datalib.add(ob)
    leaf.lib_addUser(ob)
    ctx().scene.add(ob)
    for (const other of [...ctx().scene.objects]) {
      ctx().scene.objects.setSelect(other, other === ob)
    }
    ctx().scene.objects.setActive(ob)

    const lookLeaf = () => {
      const {mesh} = ctx().datalib.get(leaf.lib_id)
      let coords = 0
      for (const v of mesh.v) {
        const [x, y, z] = mesh.v.co.subarray(v * 3, v * 3 + 3)
        coords += (v + 1) * (x + 2 * y + 3 * z)
      }
      const uvs = mesh.attrs.get(2, 'uv').column.data
      let uv = 0
      for (const c of mesh.c) {
        uv += (c + 1) * (uvs[c * 2] + 2 * uvs[c * 2 + 1])
      }
      const select = mesh.attrs.get(0, '.select')?.column.data
      return [mesh.v.count, coords, uv, [...mesh.v].filter((v) => select?.[v]).length]
    }
    r.leaf = [lookLeaf()]
    const selectAll = () => exec('leafmesh.select_all(mode="ALL")')
    for (const step of [selectAll, move, resetUVs, addLight, undo, undo, undo, undo]) {
      await step()
      r.leaf.push(lookLeaf())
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
  console.warn('[undo_reload] skipped: needs NW.js and the app bundle')
}

const describeRun = canRun ? describe : describe.skip

describeRun.each(backendTable(backends))('undo across a reload of the scene (%s)', (backend) => {
  let result: EvalResult

  beforeAll(() => {
    const args = [
      '--app-storage-dir',
      fs.mkdtempSync(Path.join(os.tmpdir(), 'undoreload-')),
      '--headless',
      '--no-devtools',
      '--backend',
      backend,
      '--gen-scene',
      'litemesh-cube',
      '--eval',
      EVAL,
    ]
    const dump = bootDump(nwExe!, args, {tmpPrefix: 'undoreload-'}) as {evalResult?: EvalResult}
    if (dump.evalResult === undefined) {
      throw new Error('dump has no evalResult')
    }
    result = dump.evalResult
  }, 130000)

  /** Expects the scenario's steps to leave the mesh in these states. */
  const expectStates = (name: string, states: number[][]): void => {
    const run = result.runs[name]
    expect(result.error).toBeUndefined()
    expect(run.map(([verts]) => verts)).toEqual(states.map(([verts]) => verts))
    run.forEach(([, sum], i) => expect(sum).toBeCloseTo(states[i][1], 3))
  }

  test('strokes that change the topology undo and redo', () => {
    const [start, first, second] = result.runs['strokes']
    expect(new Set([start[0], first[0], second[0]]).size).toBe(3)
    expectStates('strokes, reload', [second, first, start, first, second])
  })

  test('they undo after a tool that reloads the scene to undo itself', () => {
    const [start, first, second] = result.runs['strokes']
    expectStates('light', [second, second, second, first, start, first, second])
  })

  test('they undo after a tool that restores the mesh from its own copy', () => {
    const [start, first, second] = result.runs['strokes']
    const symmetrized = result.runs['symmetrize'][1]
    expect(symmetrized[0]).not.toBe(second[0])
    expectStates('symmetrize', [second, symmetrized, second, first, start, first, second])
  })

  test('a move undoes', () => {
    const [before, after] = result.runs['move']
    expect(Math.abs(after[1] - before[1])).toBeGreaterThan(1)
    expectStates('move', [before, after, after, after, before, after, before])
  })

  test('a UV edit undoes', () => {
    const [before, after, ...rest] = result.uvs
    expect(result.error).toBeUndefined()
    expect(after).not.toBe(before)
    expect(rest).toEqual([after, after, before, after])
  })

  test('a UV edit undoes and redoes after a stroke that changed the topology was undone', () => {
    const [before, edited, stroked, ...rest] = result.uvsAndStroke
    expect(result.error).toBeUndefined()
    expect(new Set([before, edited, stroked]).size).toBe(3)
    expect(rest).toEqual([edited, before, edited, stroked, edited, before, edited])
  })

  test('a selection, a move and a UV edit of a leafmesh undo', () => {
    const [start, selected, moved, edited, lit, ...undone] = result.leaf
    expect(result.error).toBeUndefined()
    expect(new Set([start, selected, moved, edited].map(String)).size).toBe(4)
    expect(lit).toEqual(edited)
    expect(undone).toEqual([edited, moved, selected, start])
  })
})

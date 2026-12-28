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

/** The selected vertices, edges and faces by position, since saving a mesh can renumber them. */
type Selection = string[][]

interface EvalResult {
  error?: string
  selections: Record<string, Selection>
  /** The marked seams, the sharp edges and the material of each face, which has one. */
  marks: Record<string, string[][]>
  /** Sum of the squared vertex positions. */
  meshes: Record<string, number>
  /** How many vertices a stroke moved. */
  moved: Record<string, number>
  /** Whether the engine's brush culled backfaces, by stroke. */
  culls: Record<string, boolean>
  /** The ends of the lines that a tool drew, in the space of the object. */
  lines: Record<string, number[][]>
  /** What a click on each vertex (0), edge (1) and face (2) of a LeafMesh cube selected. */
  clicks: {domain: number; hidden: boolean; middle: string; selected: string[]}[]
  /** The LeafMesh vertices that the pointer highlighted. */
  hovers: string[]
  /** Whether saving the mesh renumbers its vertices, its edges and its faces. */
  renumbered: boolean[]
}

const emptyResult = (): EvalResult => ({
  selections: {},
  marks     : {},
  meshes    : {},
  moved     : {},
  culls     : {},
  lines     : {},
  clicks    : [],
  hovers    : [],
  renumbered: [],
})

/** An app session: helpers, then `steps`, which fill in the result. */
function session(dir: string, steps: string): string {
  return `(async () => {
  const r = ${JSON.stringify(emptyResult())}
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
    /** A left click as the view passes it to the toolmode. */
    const toolmodeClick = (x, y, init) => {
      const {size} = ctx().view3d
      ctx().toolmode.on_mousedown(new PointerEvent('pointerdown', init), x * size[0], y * size[1])
    }
    const lookFromElsewhere = () => {
      const cam = ctx().view3d.activeCamera
      cam.pos.loadXYZ(-15, 22, -9)
      cam.regen_mats()
    }

    const place = (co) => co.map((n) => Math.round(n * 1000) / 1000 + 0).join(' ')
    /** The place of each vertex, edge and face, by its index. */
    const places = () => {
      const {data} = ctx().object
      const live = data._intVecOut()
      data.mesh.liveElems(2, live.vec)
      const all = [new Map(), new Map(), new Map()]
      for (const face of Array.from(live.read())) {
        for (const [domain, list, size] of [[0, 'faceVertList', 3], [1, 'faceEdgeList', 6]]) {
          const idx = data._intVecOut()
          const co = data._floatVecOut()
          data.mesh[list](face, idx.vec, co.vec)
          const elems = Array.from(idx.read())
          const coords = Array.from(co.read())
          for (const [i, elem] of elems.entries()) {
            const ends = coords.slice(i * size, (i + 1) * size)
            all[domain].set(elem, size === 3 ? place(ends) : place([0, 1, 2].map((k) => (ends[k] + ends[k + 3]) / 2)))
          }
          if (domain === 0) {
            all[2].set(face, elems.map((v) => all[0].get(v)).sort().join(', '))
          }
        }
      }
      return all
    }
    const placesOf = (domain, test) => [...domain].filter(([elem]) => test(elem)).map(([, at]) => at).sort()
    const selected = () => {
      const {mesh} = ctx().object.data
      return places().map((domain, i) => placesOf(domain, (elem) => mesh.elemSelected(i, elem)))
    }
    const marked = () => {
      const {mesh} = ctx().object.data
      const [, edges, faces] = places()
      return [
        placesOf(edges, (edge) => mesh.edgeFlagKind(edge, 0)),
        placesOf(edges, (edge) => mesh.edgeFlagKind(edge, 1)),
        placesOf(faces, (face) => mesh.faceMaterial(face)),
      ]
    }
    const leaf = () => _addons.getAddonAPI('leafmesh').exports.leafmesh
    const leafSelected = () => {
      const {listSelected, elementPoint} = leaf()
      const {mesh} = ctx().object.data
      return Object.entries({vert: 0, edge: 1, face: 4}).map(([name, domain]) =>
        listSelected(mesh, domain).map((elem) => {
          const co = [0, 0, 0]
          elementPoint(mesh, name, elem, co)
          return place(co)
        }).sort()
      )
    }

    /** Runs each gesture, records what it left as "name", and undoes them all. */
    const record = async (gestures, look) => {
      const first = stack().cur
      const steps = {}
      for (const [name, gesture] of Object.entries(gestures)) {
        const before = stack().cur
        await gesture()
        await sleep(100)
        steps[name] = stack().cur - before
        look(name)
      }
      while (stack().cur > first) {
        await stack().undo()
      }
      nodefs.writeFileSync(pathOf('steps.json'), JSON.stringify(steps))
    }
    /** Redoes what record() undid, and records it as "name, reopened". */
    const redoAll = async (look) => {
      for (const [name, count] of Object.entries(JSON.parse(nodefs.readFileSync(pathOf('steps.json'), 'utf8')))) {
        for (let i = 0; i < count; i++) {
          await stack().redo()
        }
        look(name + ', reopened')
      }
    }

    /** The ends of the lines drawn in the view, in the space of the object. */
    const drawnLines = () => {
      const {view3d, object} = ctx()
      const matrix = object.outputs.matrix.getValue()
      const inverse = new matrix.constructor(matrix)
      inverse.invert()
      return [...view3d.drawlines].flatMap(({v1, v2}) => [v1, v2]).map((v) => {
        const local = new object.location.constructor(v)
        local.multVecMatrix(inverse)
        return [local[0], local[1], local[2]]
      })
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

const MOVE_OBJECT = `
    ctx().scene.switchToolMode('boxmodel')
    const {object} = ctx()
    object.location.loadXYZ(3, -2, 1)
    object.rotationEuler.loadXYZ(0.3, 0.5, 0.2)
    object.scale.loadXYZ(1.5, 1, 0.75)
    object.graphUpdate()
    await sleep(200)
    _sculptcoreStrokeTester.frameMeshInCamera()`

const LINES = `
    ${MOVE_OBJECT}

    await exec('litemesh.loop_cut()')
    pointer('pointermove', 0.5, 0.5)
    r.lines['loop cut'] = drawnLines()
    await rightClick()

    ctx().view3d.resetDrawLines()
    await exec('litemesh.mark_seam(vStart=0 vEnd=40)')
    r.lines.seam = drawnLines()
    await stack().undo()`

const SELECT = `
    ${LINES}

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

/** A stroke that merges vertices leaves gaps in the numbering, which a save closes. */
const PICKS = `
    ${MOVE_OBJECT}
    ctx().scene.switchToolMode('sculptcore')
    await _sculptcoreStrokeTester.runStroke({
      points: [[0.5, 0.35], [0.55, 0.35]], radius: 60, sculptTool: 0,
      brushSettings: {strength: 0.01}, dyntopo: {edgeSizePercent: 200}
    })
    r.renumbered = places().map((domain) => Math.max(...domain.keys()) >= domain.size)
    await _sculptcoreStrokeTester.runStroke({points: [[0.4, 0.5], [0.45, 0.5]], radius: 60, sculptTool: 18})
    ctx().scene.switchToolMode('boxmodel')
    await sleep(200)

    const mode = (mode) => {
      ctx().toolmode.boxModelSelMode = mode
    }
    const run = async (path, ...clicks) => {
      await exec(path)
      for (const [x, y, init] of clicks) {
        click(x, y, init)
      }
      await rightClick()
    }
    const look = (name) => {
      r.selections[name] = selected()
      r.marks[name] = marked()
    }

    look('start')
    await record({
      'box': async () => {
        mode(3)
        await exec('litemesh.select_box()')
        drag([[0.3, 0.3], [0.6, 0.6]])
      },
      'box, deselecting': async () => {
        mode(1)
        await exec('litemesh.select_box()')
        drag([[0.4, 0.4], [0.5, 0.5]], {shiftKey: true})
      },
      'vertex': async () => {
        mode(1)
        await exec('litemesh.select_nearest()')
        click(0.45, 0.4)
      },
      'edge': async () => {
        mode(2)
        await exec('litemesh.select_nearest()')
        click(0.55, 0.45)
      },
      'face, toggled': async () => {
        mode(4)
        await exec('litemesh.select_nearest()')
        click(0.4, 0.55, {shiftKey: true})
      },
      'vertex, by the toolmode': () => {
        mode(1)
        toolmodeClick(0.6, 0.5)
      },
      'edge loop, by the toolmode': () => {
        mode(2)
        toolmodeClick(0.5, 0.45)
        toolmodeClick(0.5, 0.45)
      },
      'poly group': async () => {
        mode(1)
        await exec('litemesh.select_polygroup()')
        click(0.42, 0.5)
      },
      'path': async () => {
        mode(1)
        await run('litemesh.select_path()', [0.6, 0.6], [0.4, 0.62])
      },
      'circle': async () => {
        await exec('litemesh.select_circle()')
        drag([[0.45, 0.5], [0.55, 0.5]])
        await rightClick()
      },
      'seam': () => run('litemesh.mark_seam_interactive()', [0.4, 0.4], [0.6, 0.45], [0.55, 0.6]),
      'sharp edge': () => run('litemesh.mark_sharp_interactive()', [0.45, 0.6], [0.6, 0.55]),
      'material': async () => {
        await exec('litemesh.assign_material_polygroup(slot=1)')
        click(0.42, 0.5)
      },
    }, look)
    look('undone')
    save('picks.wproj')`

const REDO_PICKS = `
    await load('picks.wproj')
    lookFromElsewhere()
    ctx().toolmode.boxModelSelMode = 4
    const look = (name) => {
      r.selections[name] = selected()
      r.marks[name] = marked()
    }
    look('loaded')
    await redoAll(look)`

const LEAF_SELECT = `
    _addons.enable('leafmesh')
    const data = new (leaf().LeafMeshData)()
    const removed = leaf().makeCube(data.mesh, 1)
    leaf().makeCube(data.mesh, SIZE)
    for (const vert of removed.verts) {
      data.mesh.killVert(vert)
    }
    ctx().datalib.add(data)
    ctx().object.data = data
    data.lib_addUser(ctx().object)
    ctx().object.graphUpdate()
    ctx().scene.switchToolMode('leafmesh')
    await sleep(500)
    _sculptcoreStrokeTester.frameMeshInCamera()

    // LeafMesh takes a click on a vertex only
    const clickCorner = (corner, press = click, init) => {
      const {view3d, object} = ctx()
      const co = new object.location.constructor(corner.map((n) => (n * SIZE) / 2))
      co.multVecMatrix(object.outputs.matrix.getValue())
      view3d.project(co)
      press(co[0] / view3d.size[0], co[1] / view3d.size[1], init)
    }
    const mode = (mode) => {
      ctx().toolmode.leafMeshSelMode = mode
    }
    const look = (name) => {
      r.selections['leaf ' + name] = leafSelected()
    }
    ctx().toolmode.selectRadius = 120
    look('start')
    await record({
      'circle': async () => {
        mode(7)
        await exec('leafmesh.select_circle()')
        drag([[0.3, 0.5], [0.5, 0.5], [0.7, 0.5], [0.5, 0.3], [0.5, 0.7]])
        drag([[0.7, 0.5]], {shiftKey: true})
        await rightClick()
      },
      'box, deselecting': async () => {
        await exec('leafmesh.select_box()')
        drag([[0.1, 0.1], [0.55, 0.55]], {shiftKey: true})
      },
      'vertex': async () => {
        mode(1)
        await exec('leafmesh.select_nearest()')
        clickCorner([1, 1, 1])
      },
      'vertex, toggled by the toolmode': () => clickCorner([-1, 1, 1], toolmodeClick, {shiftKey: true}),
      'box': async () => {
        mode(6)
        await exec('leafmesh.select_box()')
        drag([[0.1, 0.1], [0.6, 0.6]])
      },
      'click on nothing': () => toolmodeClick(0.01, 0.01),
    }, look)
    look('undone')
    save('leaf.wproj')

    const beside = (pixels, press) => (x, y) => press(x + pixels / ctx().view3d.size[0], y)
    const hover = (x, y) => {
      const {size} = ctx().view3d
      ctx().toolmode.on_mousemove(new PointerEvent('pointermove'), x * size[0], y * size[1])
      const vert = data.getHighlightElement(0)
      r.hovers.push(vert === undefined ? 'nothing' : place(data.mesh.v.co.slice(vert * 3, vert * 3 + 3)))
    }
    mode(1)
    for (const pixels of [15, 40]) {
      clickCorner([1, 1, 1], beside(pixels, hover))
      clickCorner([1, 1, 1], beside(pixels, toolmodeClick))
      await sleep(100)
      look(pixels + ' pixels beside a vertex')
    }

    // every corner, and a point beside the middle of every edge and every face, by where the middle is
    const isHidden = (at) => {
      const {view3d, object} = ctx()
      const co = new object.location.constructor(at.map((n) => (n * SIZE) / 2))
      co.multVecMatrix(object.outputs.matrix.getValue())
      const mpos = new object.location.constructor(co)
      view3d.project(mpos)
      const [hit] = data.castViewRay(ctx(), view3d, object, 4, mpos) ?? []
      return hit !== undefined && hit.p3d.vectorDistance(co) > 0.1
    }
    for (const x of [-1, 0, 1]) {
      for (const y of [-1, 0, 1]) {
        for (const z of [-1, 0, 1]) {
          const middle = [x, y, z]
          const zeros = middle.filter((n) => n === 0).length
          if (zeros === 3) {
            continue
          }
          const at = middle.map((n) => n || 0.6)
          mode([1, 2, 4][zeros])
          toolmodeClick(0.01, 0.01)
          clickCorner(at, toolmodeClick)
          await sleep(20)
          r.clicks.push({
            domain  : zeros,
            hidden  : isHidden(at),
            middle  : place(middle.map((n) => (n * SIZE) / 2)),
            selected: leafSelected()[zeros]
          })
        }
      }
    }`.replaceAll('SIZE', String(SIZE))

const REDO_LEAF_SELECT = `
    _addons.enable('leafmesh')
    await load('leaf.wproj')
    lookFromElsewhere()
    ctx().toolmode.leafMeshSelMode = 1
    await redoAll((name) => {
      r.selections['leaf ' + name] = leafSelected()
    })`

const STROKE = `
    ctx().scene.switchToolMode('sculptcore')
    _sculptcoreStrokeTester.frameMeshInCamera()
    const recordStroke = (name) => {
      r.meshes[name] = meshSum()
      const {wasmBrush} = stack().headOp ?? {}
      if (wasmBrush) {
        r.culls[name] = wasmBrush.cull_backfaces
      }
    }

    recordStroke('start')
    for (const cull of [true, false]) {
      ctx().toolmode.sceneCullBackfaces = cull
      const before = ctx().object.data.dumpVertCo().co.map((co) => [...co])
      await _sculptcoreStrokeTester.runStroke({
        points: [[0.48, 0.5], [0.52, 0.5]], radius: 1000, brushSettings: {strength: 1}
      })
      recordStroke(cull ? 'culled' : 'not culled')
      const {co: after} = ctx().object.data.dumpVertCo()
      r.moved[cull ? 'culled' : 'not culled'] = before.filter((co, i) =>
        co.some((value, axis) => Math.abs(value - after[i][axis]) > 0.0001)
      ).length
      ctx().toolmode.sceneCullBackfaces = !cull
      await stack().rerun(stack().headOp)
      recordStroke(cull ? 'culled, rerun' : 'not culled, rerun')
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
  const all = emptyResult()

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
    for (const key of Object.keys(all) as (keyof EvalResult)[]) {
      Object.assign(all[key] as object, evalResult[key])
    }
  }
  return all
}

const count = (selection: Selection) => selection.reduce((sum, domain) => sum + domain.length, 0)

describeRun('box modeling gestures on a moved, rotated and scaled object', () => {
  let r: EvalResult

  beforeAll(() => {
    r = runSessions([SELECT, REDO_SELECT], 0)
  }, 250000)

  test.each(['loop cut', 'seam'])('the lines of the %s tool lie on the object', (tool) => {
    const lines = r.lines[tool]
    expect(lines.length).toBeGreaterThan(0)
    const half = Math.max(...lines.flat().map(Math.abs))
    for (const point of lines) {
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

const PICK_GESTURES = [
  'box',
  'box, deselecting',
  'vertex',
  'edge',
  'face, toggled',
  'vertex, by the toolmode',
  'edge loop, by the toolmode',
  'poly group',
  'path',
  'circle',
  'seam',
  'sharp edge',
  'material',
]

describeRun('gestures on a mesh whose elements are renumbered when it is saved', () => {
  let r: EvalResult
  const state = (name: string) => [...r.selections[name], ...r.marks[name]]

  beforeAll(() => {
    r = runSessions([PICKS, REDO_PICKS], 0)
  }, 250000)

  test('the save renumbers, and changes nothing else', () => {
    expect(r.renumbered).toEqual([true, true, true])
    expect(state('undone')).toEqual(state('start'))
    expect(state('loaded')).toEqual(state('start'))
  })

  test.each(PICK_GESTURES)('%s: does something, and redoes in the reopened project, seen from elsewhere', (name) => {
    const before = ['start', ...PICK_GESTURES][PICK_GESTURES.indexOf(name)]
    expect(state(name)).not.toEqual(state(before))
    expect(state(`${name}, reopened`)).toEqual(state(name))
  })
})

const LEAF_GESTURES = [
  'circle',
  'box, deselecting',
  'vertex',
  'vertex, toggled by the toolmode',
  'box',
  'click on nothing',
]

describeRun('gestures on a LeafMesh whose elements are renumbered when it is saved', () => {
  let selections: EvalResult['selections']
  let clicks: EvalResult['clicks']
  let hovers: string[]

  beforeAll(() => {
    ;({selections, clicks, hovers} = runSessions([LEAF_SELECT, REDO_LEAF_SELECT], 0))
  }, 250000)

  test.each(LEAF_GESTURES)('%s: does something, and redoes in the reopened project, seen from elsewhere', (name) => {
    const before = ['start', ...LEAF_GESTURES][LEAF_GESTURES.indexOf(name)]
    expect(selections[`leaf ${name}`]).not.toEqual(selections[`leaf ${before}`])
    expect(selections[`leaf ${name}, reopened`]).toEqual(selections[`leaf ${name}`])
  })

  test('undo takes them all back', () => {
    expect(selections['leaf undone']).toEqual(selections['leaf start'])
  })

  test('the pointer can miss a vertex by some pixels', () => {
    const corner = Array(3)
      .fill(SIZE / 2)
      .join(' ')
    expect(hovers).toEqual([corner, 'nothing'])
    expect(selections['leaf 15 pixels beside a vertex']).toEqual([[corner], [], []])
    expect(selections['leaf 40 pixels beside a vertex']).toEqual([[], [], []])
  })

  // the view shows two faces of the cube
  test.each([
    ['vertex', 0, 6],
    ['edge', 1, 7],
    ['face', 2, 2],
  ])('a click anywhere on a visible %s selects it, and a hidden one is not selected', (_name, domain, visible) => {
    const shown = clicks.filter((click) => click.domain === domain && !click.hidden)
    expect(shown.length).toBe(visible)
    for (const {middle, selected} of shown) {
      expect(selected).toEqual([middle])
    }
    for (const {middle, selected} of clicks.filter((click) => click.domain === domain && click.hidden)) {
      expect(selected).not.toContain(middle)
    }
  })
})

describeRun('a stroke whose brush shares the backface culling of the toolmode', () => {
  let r: EvalResult

  beforeAll(() => {
    r = runSessions([STROKE, REDO_STROKE], 1)
  }, 250000)

  test('culls as the toolmode says', () => {
    expect(r.culls.culled).toBe(true)
    expect(r.culls['not culled']).toBe(false)
    // the brush covers the whole sphere, and only half of the sphere faces the
    // view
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

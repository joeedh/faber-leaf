/**
 * Turning an addon on or off with a project open, through the checkbox in the settings.
 * The data of the addon becomes a placeholder and comes back, the project can be saved in
 * both states, and older undo steps still work.
 *
 * Prerequisites (else self-skips, logged): a resolvable NW.js and the app bundle
 * (`pnpm build`); the native backend also needs its addon.
 */

import fs from 'node:fs'
import os from 'node:os'
import Path from 'node:path'
import {bootDump, REPO_ROOT, resolveNwjsExe} from './nwjs_boot'
import {backendTable, isDefaultBackendPass, selectedBackends} from './split'

const BUNDLE = Path.join(REPO_ROOT, 'build', 'entry_point.js')
const NATIVE_ADDON = Path.join(REPO_ROOT, 'sculptcore', 'build', 'native-node', 'sculptcore_node.node')

/** Helpers for the scripts below. Loading a project replaces its data blocks, so nothing holds on to one. */
const PRELUDE = `
  const state = _appstate
  const alerts = []
  window.alert = (message) => { alerts.push(message) }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const stack = () => state.toolstack
  const leaf = () => _addons.getAddonAPI('leafmesh').exports.leafmesh
  const checkbox = document.createElement('check-x')
  checkbox.ctx = state.ctx
  const toggle = async (id, on) => {
    state.settings.syncAddonList()
    const path = "settings.addons['" + id + "'].enabled"
    // without this, changes of one checkbox that follow each other are one undo step
    checkbox.undoBreakPoint()
    await checkbox.setPathValueUndo(state.ctx, path, on)
    await stack().idle()
    await sleep(50)
  }
  // throws if the project cannot be saved
  const save = () => state.createFile({save_screen: true, save_library: true, save_toolstack: true})
  const mode = () => state.ctx.scene.toolmode.constructor.name
  const look = (id) => {
    const block = state.datalib.get('LeafTest')
    save()
    return {
      enabled: _addons.isEnabled(id),
      flag   : state.settings.addonSettings[id].enabled,
      cls    : block.constructor.name,
      verts  : block.mesh ? block.mesh.arrays[0].count : -1,
      linked : state.ctx.object.data === block,
      modes  : state.ctx.scene.toolmodes.map((m) => m._origClsname || m.constructor.name).filter((n) => /leaf/i.test(n)).length,
    }
  }
  const addLeafMesh = () => {
    const data = new (leaf().LeafMeshData)()
    leaf().makeCube(data.mesh, 1)
    data.name = 'LeafTest'
    state.datalib.add(data)
    state.ctx.object.data = data
    data.lib_addUser(state.ctx.object)
    state.ctx.scene.switchToolMode('leafmesh')
  }
  const sum = () => {
    let total = 0
    for (const co of state.ctx.object.data.dumpVertCo().co) {
      total += co[0] * co[0] + co[1] * co[1] + co[2] * co[2]
    }
    return total
  }
  const stroke = () => _sculptcoreStrokeTester.runStroke({
    points       : [[0.48, 0.5], [0.52, 0.5]],
    radius       : 200,
    brushSettings: {strength: 1},
  })
`

const nwExe = resolveNwjsExe()
const haveApp = nwExe !== undefined && fs.existsSync(BUNDLE)
const backends = selectedBackends(fs.existsSync(NATIVE_ADDON))
if (!haveApp) {
  // eslint-disable-next-line no-console
  console.warn('[addon_toggle] skipped: needs NW.js and the app bundle')
}

const tempDir = () => fs.mkdtempSync(Path.join(os.tmpdir(), 'addontoggle-'))

/** Runs `body` in the app. It fills `r`, which is returned. */
function run<T>(body: string, storage = tempDir(), backend = 'wasm'): T & {error?: string} {
  const script = `(async () => {
    const r = {}
    globalThis.__evalTestResult = r
    try {
      ${PRELUDE}
      ${body}
    } catch (error) {
      r.error = String((error && error.stack) || error)
    }
  })()`
  const args = ['--app-storage-dir', storage, '--headless', '--no-devtools', '--backend', backend]
  args.push('--gen-scene', 'litemesh-cube', '--eval', script)
  const dump = bootDump(nwExe!, args, {tmpPrefix: 'addontoggle-'}) as {evalResult?: T & {error?: string}}
  if (dump.evalResult === undefined) {
    throw new Error('dump has no evalResult')
  }
  return dump.evalResult
}

interface Look {
  enabled: boolean
  flag: boolean
  cls: string
  verts: number
  linked: boolean
  modes: number
}

const ON: Look = {enabled: true, flag: true, cls: 'LeafMeshData', verts: 8, linked: true, modes: 1}
const OFF: Look = {enabled: false, flag: false, cls: 'MissingDataBlock', verts: -1, linked: false, modes: 1}

const describeOnce = haveApp && isDefaultBackendPass() ? describe : describe.skip
const describeBackends = haveApp && backends.length > 0 ? describe : describe.skip

describeOnce('turning leafmesh off and on', () => {
  test('its data becomes a placeholder and comes back, also through undo and redo', () => {
    const r = run<{looks: Look[]}>(`
      await toggle('leafmesh', true)
      addLeafMesh()
      r.looks = [look('leafmesh')]
      const steps = [
        () => toggle('leafmesh', false),
        () => stack().undo(),
        () => stack().redo(),
        () => toggle('leafmesh', true),
        () => stack().undo(),
        () => stack().redo(),
      ]
      for (const step of steps) {
        await step()
        r.looks.push(look('leafmesh'))
      }
    `)
    expect(r.error).toBeUndefined()
    expect(r.looks).toEqual([ON, OFF, ON, OFF, ON, OFF, ON])
  }, 130000)

  test('a project that was opened while it was off gets its data back, and the setting is stored', () => {
    const storage = tempDir()
    const project = JSON.stringify(Path.join(storage, 'leaf.wproj'))
    const settings = Path.join(storage, 'settings.json')
    const isStoredOn = () => /leafmesh[^}]*?enabled[^a-z]*true/.test(fs.readFileSync(settings, 'utf-8'))

    const written = run(
      `
      await toggle('leafmesh', true)
      addLeafMesh()
      require('fs').writeFileSync(${project}, new Uint8Array(save()))
      await toggle('leafmesh', false)
    `,
      storage
    )
    expect(written.error).toBeUndefined()
    expect(isStoredOn()).toBe(false)

    const r = run<{looks: Look[]}>(
      `
      const bytes = require('fs').readFileSync(${project})
      state.loadFile(new Uint8Array(bytes).buffer)
      state.settings.syncAddonList()
      r.looks = [look('leafmesh')]
      await toggle('leafmesh', true)
      r.looks.push(look('leafmesh'))
    `,
      storage
    )
    expect(r.error).toBeUndefined()
    expect(r.looks).toEqual([OFF, ON])
    expect(isStoredOn()).toBe(true)
  }, 260000)

  test('a change that fails leaves the project as it was', () => {
    const r = run<{throws: Look; load: Look; legacy: Look; screens: boolean; alerts: string[]}>(`
      await toggle('leafmesh', true)
      addLeafMesh()
      const rec = _addons.idmap.get('leafmesh')
      const {addon} = rec
      const screens = () => [...state.datalib.screen].map((block) => block.screen)
      const before = screens()

      // fails after the load has replaced the datalib
      const {loadFile_initDatalib} = state
      state.loadFile_initDatalib = () => {
        delete state.loadFile_initDatalib
        throw new Error('test load')
      }
      await toggle('leafmesh', false)
      r.load = look('leafmesh')
      r.screens = screens().length === before.length && screens().every((s, i) => s === before[i])

      await toggle('leafmesh', false)
      rec.addon = {...addon, register() { throw new Error('test register') }}
      await toggle('leafmesh', true)
      r.throws = look('leafmesh')
      rec.addon = addon

      state.datalib.get('LeafTest')._legacyStructIds = true
      // loads the project again, which must not lose the mark
      await toggle('uv_editor', false)
      await toggle('leafmesh', true)
      r.legacy = look('leafmesh')
      r.alerts = alerts
    `)
    expect(r.error).toBeUndefined()
    expect(r.load).toEqual(ON)
    expect(r.screens).toBe(true)
    expect(r.throws).toEqual(OFF)
    expect(r.legacy).toEqual(OFF)
    expect(r.alerts).toEqual([
      expect.stringContaining('test load'),
      expect.stringContaining('failed to register'),
      expect.stringContaining('older version'),
    ])
  }, 130000)

  test('data that needs something loaded first comes back when that is done', () => {
    const r = run<{during: unknown; lockedKeys: number; keys: number; saved: boolean; after: Look; locked: boolean}>(`
      await toggle('leafmesh', true)
      addLeafMesh()
      await toggle('leafmesh', false)

      const rec = _addons.idmap.get('leafmesh')
      const {addon} = rec
      rec.addon = {
        ...addon,
        register(api) {
          addon.register(api)
          api.registerBootTask(() => sleep(1500), 'test')
        },
      }
      let keys = 0
      document.body.addEventListener('keydown', () => { keys++ })
      const press = () => document.body.dispatchEvent(new KeyboardEvent('keydown', {key: 'F20', bubbles: true}))

      await toggle('leafmesh', true)
      r.during = {cls: state.datalib.get('LeafTest').constructor.name, locked: state.documentLocked}
      press()
      r.lockedKeys = keys
      r.saved = (await state.autosave?.saveNow()) !== undefined
      await sleep(2500)
      press()
      r.keys = keys
      r.locked = state.documentLocked
      r.after = look('leafmesh')
    `)
    expect(r.error).toBeUndefined()
    expect(r.during).toEqual({cls: 'MissingDataBlock', locked: true})
    expect(r.lockedKeys).toBe(0)
    expect(r.saved).toBe(false)
    expect(r.keys).toBe(1)
    expect(r.locked).toBe(false)
    expect(r.after).toEqual(ON)
  }, 130000)
})

describeOnce('turning uv_editor off with a UV editor open', () => {
  test('the area shows another editor and the project can be saved', () => {
    const r = run<{shown: string[]; listed: boolean[]; enabled: boolean[]}>(`
      const sarea = state.screen.sareas.find((s) => s.area.constructor.name !== 'View3D')
      sarea.switchEditor(_addons.getAddonAPI('uv_editor').classes.editorClasses[0])
      r.shown = []
      r.listed = []
      r.enabled = []
      const note = () => {
        save()
        r.shown.push(sarea.area.constructor.name)
        r.listed.push(sarea.editors.some((editor) => editor.constructor.name === 'UVEditor'))
        r.enabled.push(_addons.isEnabled('uv_editor'))
      }
      note()
      await toggle('uv_editor', false)
      note()
      await stack().undo()
      note()
      await sleep(500)
      note()
    `)
    expect(r.error).toBeUndefined()
    expect(r.shown[0]).toBe('UVEditor')
    expect(r.shown.slice(1)).not.toContain('UVEditor')
    expect(r.listed).toEqual([true, false, false, false])
    expect(r.enabled).toEqual([true, false, true, true])
  }, 130000)
})

describeOnce('turning leafmesh off with two app instances', () => {
  test('both projects are changed, and only the active one keeps its undo history', () => {
    const r = run<{classes: string[][]; first: number; second: string[]; undone: string[]}>(`
      const mod = await import(new URL('../build/entry_point.js', document.baseURI).href)
      const host = document.createElement('div')
      document.body.appendChild(host)
      const second = (await mod.mountFaberLeaf(host, {activate: false})).state

      await toggle('leafmesh', true)
      addLeafMesh()
      const data = new (leaf().LeafMeshData)()
      leaf().makeCube(data.mesh, 1)
      data.name = 'LeafTest'
      second.datalib.add(data)
      await second.ctx.api.execTool(second.ctx, 'material.new()')

      const classes = () => [state, second].map((s) => s.datalib.get('LeafTest')?.constructor.name)
      r.classes = [classes()]
      await toggle('leafmesh', false)
      r.classes.push(classes())
      r.first = stack().length
      r.second = [...second.toolstack].map((tool) => tool.constructor.tooldef().toolpath)
      second.createFile({save_screen: true, save_library: true, save_toolstack: true})
      await stack().undo()
      r.classes.push(classes())
    `)
    expect(r.error).toBeUndefined()
    const on = ['LeafMeshData', 'LeafMeshData']
    expect(r.classes).toEqual([on, ['MissingDataBlock', 'MissingDataBlock'], on])
    expect(r.first).toBeGreaterThan(1)
    expect(r.second).toEqual(['app.__load_file'])
  }, 130000)
})

describeBackends.each(backendTable(backends))('older strokes after an addon was changed (%s)', (backend) => {
  test('they undo and redo exactly', () => {
    const r = run<{strokes: number[]; missing: string[]; undone: number[]; redone: number[]; newStroke: number[]}>(
      `
      state.ctx.scene.switchToolMode('sculptcore')
      _sculptcoreStrokeTester.frameMeshInCamera()
      r.strokes = [sum()]
      for (let i = 0; i < 2; i++) {
        await stroke()
        r.strokes.push(sum())
      }

      r.missing = []
      await toggle('leafmesh', true)
      for (let i = 0; i < 2; i++) {
        await toggle('litemesh', false)
        save()
        r.missing.push(state.ctx.object.data.constructor.name)
        await toggle('litemesh', true)
        save()
      }
      r.strokes.push(sum())

      // the five changes and then the two strokes
      r.undone = []
      for (let i = 0; i < 7; i++) {
        await stack().undo()
        if (i >= 4) r.undone.push(sum())
      }
      r.redone = []
      for (let i = 0; i < 2; i++) {
        await stack().redo()
        r.redone.push(sum())
      }

      state.ctx.scene.switchToolMode('sculptcore')
      _sculptcoreStrokeTester.frameMeshInCamera()
      await stroke()
      r.newStroke = [sum()]
      await stack().undo()
      r.newStroke.push(sum())
    `,
      tempDir(),
      backend
    )
    expect(r.error).toBeUndefined()
    const [start, first, second, changed] = r.strokes
    expect(new Set([start, first, second]).size).toBe(3)
    expect(r.missing).toEqual(['NullObject', 'NullObject'])
    expect(changed).toBeCloseTo(second, 6)
    expect(r.undone[0]).toBeCloseTo(second, 6)
    expect(r.undone[1]).toBeCloseTo(first, 6)
    expect(r.undone[2]).toBeCloseTo(start, 6)
    expect(r.redone[0]).toBeCloseTo(first, 6)
    expect(r.redone[1]).toBeCloseTo(second, 6)
    expect(Math.abs(r.newStroke[0] - second)).toBeGreaterThan(1e-3)
    expect(r.newStroke[1]).toBeCloseTo(second, 6)
  }, 130000)
})

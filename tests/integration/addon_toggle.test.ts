/**
 * Turning an addon on or off with a project open, through the checkbox in the settings,
 * and installing or uninstalling one through the buttons there.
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
function run<T>(body: string, storage = tempDir(), backend = 'wasm', scene = 'litemesh-cube'): T & {error?: string} {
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
  if (scene) {
    args.push('--gen-scene', scene)
  }
  args.push('--eval', script)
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

describeBackends.each(backendTable(backends))('litemesh that is off when the app starts (%s)', (backend) => {
  test('a project gets its mesh back when it is turned on, and strokes work', () => {
    const storage = tempDir()
    const project = JSON.stringify(Path.join(storage, 'cube.wproj'))
    const written = run<{sum: number}>(
      `
      r.sum = sum()
      require('fs').writeFileSync(${project}, new Uint8Array(save()))
      await toggle('litemesh', false)
    `,
      storage,
      backend
    )
    expect(written.error).toBeUndefined()

    const r = run<{enabled: boolean[]; missing: string; sums: number[]; alerts: string[]}>(
      `
      r.enabled = [_addons.isEnabled('litemesh')]
      state.loadFile(new Uint8Array(require('fs').readFileSync(${project})).buffer)
      save()
      r.missing = state.ctx.object.data.constructor.name
      await toggle('litemesh', true)
      for (let i = 0; i < 100 && state.documentLocked; i++) await sleep(100)
      save()
      r.enabled.push(_addons.isEnabled('litemesh'))
      r.sums = [sum()]
      state.ctx.scene.switchToolMode('sculptcore')
      _sculptcoreStrokeTester.frameMeshInCamera()
      await stroke()
      r.sums.push(sum())
      await stack().undo()
      r.sums.push(sum())
      r.alerts = alerts
    `,
      storage,
      backend,
      ''
    )
    expect(r.error).toBeUndefined()
    expect(r.enabled).toEqual([false, true])
    expect(r.missing).toBe('NullObject')
    expect(r.alerts).toEqual([])
    expect(r.sums[0]).toBeCloseTo(written.sum, 6)
    expect(Math.abs(r.sums[1] - r.sums[0])).toBeGreaterThan(1e-3)
    expect(r.sums[2]).toBeCloseTo(r.sums[0], 6)
  }, 260000)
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

/** An addon with a block type and a tool mode. The versions store different fields. */
function probeAddonSource(version: number): string {
  const fields = version === 1 ? 'value : int;' : 'extra : int; value : int;'
  const modeFields = version === 1 ? 'size : int;' : 'label : string; size : int;'
  return `
    const {DataBlock, ToolMode} = globalThis._framework.api
    const {nstructjs} = globalThis._framework.pathux
    export class ProbeData extends DataBlock {
      constructor() {
        super()
        this.value = 0
        this.extra = 5
      }
      static blockDefine() {
        return {typeName: 'probe', defaultName: 'Probe', uiName: 'Probe', flag: 0, icon: -1}
      }
      static STRUCT = nstructjs.inlineRegister(this, 'probe.ProbeData { ${fields} }')
    }
    export class ProbeMode extends ToolMode {
      size = 3
      label = 'new'
      static toolModeDefine() {
        return {name: 'probe', uiname: 'Probe', flag: 0, icon: -1, description: '', transWidgets: []}
      }
      static STRUCT = nstructjs.inlineRegister(this, 'probe.ProbeMode { ${modeFields} }')
    }
    export const addonDefine = {name: 'Probe', version: ${version}}
    export function register(api) {
      api.exportNamespace('probe', {ProbeData, version: ${version}})
      api.register(ProbeData)
      api.register(ProbeMode)
      api.registerUndoStorage(() => { globalThis.probeCleared = (globalThis.probeCleared ?? 0) + 1 }, 'probe')
    }
    export function unregister() {}
    export function handleArgv(api, argv) { globalThis.probeArgv = argv }
    export function validArgv(api, argv) { return argv.includes('--probe') }
  `
}

/** Base64 of the zip that a user would pick. */
async function probeZip(version: number): Promise<string> {
  await import(Path.join(REPO_ROOT, 'scripts/extern/jszip/jszip.js'))
  const {JSZip} = globalThis as unknown as {
    JSZip: new () => {file(name: string, data: string): void; generateAsync(options: {type: 'base64'}): Promise<string>}
  }
  const zip = new JSZip()
  const manifest = {id: 'probe', name: 'Probe', version: `${version}.0.0`, entry: 'main.js', buildMode: 'prebuilt'}
  zip.file('manifest.json', JSON.stringify(manifest))
  zip.file('main.js', probeAddonSource(version))
  return zip.generateAsync({type: 'base64'})
}

/** Uses the buttons of the settings. Needs PRELUDE. */
const INSTALL_PRELUDE = `
  const questions = []
  window.confirm = (question) => { questions.push(question); return true }
  // the real one opens a dialog on the desktop
  let pickers = 0
  HTMLInputElement.prototype.showPicker = HTMLInputElement.prototype.click = function () { pickers++ }
  let rebuilt = 0
  const press = async (label, index = 0) => {
    const con = document.createElement('container-x')
    con.ctx = state.ctx
    state.screen.sareas[0].area.shadow.appendChild(con)
    con.checkInit()
    state.settings.syncAddonList()
    customElements.get('settings-editor-x').buildAddonsSettings(con, () => { rebuilt++ })
    const find = (node) => {
      if (node.tagName?.startsWith('BUTTON') && node.getAttribute('name')?.startsWith(label)) return [node]
      return [...(node.shadowRoot?.childNodes ?? node.shadow?.childNodes ?? []), ...node.childNodes].flatMap(find)
    }
    const button = find(con)[index]
    if (!button) throw new Error('no button ' + label)
    const before = rebuilt
    button.onclick()
    con.remove()
    return async () => {
      for (let i = 0; i < 200 && rebuilt === before; i++) await sleep(25)
      if (rebuilt === before) throw new Error(label + ' did not finish: ' + alerts.join())
    }
  }
  const install = async (zip) => {
    const done = await press('Install')
    const input = document.querySelector('input[type=file]')
    const files = new DataTransfer()
    files.items.add(new File([Uint8Array.from(atob(zip), (c) => c.charCodeAt(0))], 'probe.zip'))
    input.files = files.files
    input.dispatchEvent(new Event('change'))
    await done()
    if (pickers === 0) throw new Error('the install button did not open a file picker')
    if (alerts.length > 0) throw new Error(alerts.join())
  }
  const uninstall = async () => {
    // the fixtures of other tests can be in the list too, each with a button
    const removable = _addons.addons.filter((rec) => rec.manifest && !rec.builtin)
    const done = await press('Uninstall', removable.findIndex((rec) => rec.manifest.id === 'probe'))
    await done()
  }
  const probe = () => _addons.getAddonAPI('probe').exports.probe
  const addProbe = () => {
    const data = new (probe().ProbeData)()
    data.name = 'ProbeTest'
    data.value = 7
    state.datalib.add(data)
  }
  const lookProbe = () => {
    save()
    const {constructor, value, extra} = state.datalib.get('ProbeTest')
    return {cls: constructor.name, value, extra}
  }
  const steps = () => [...stack()].map((tool) => tool.constructor.tooldef().toolpath)
`

describeOnce('installing and uninstalling an addon', () => {
  test('its data becomes a placeholder, and a later version of the addon reads it', async () => {
    const r = run<{
      looks: unknown[]
      steps: string[][]
      listed: boolean[]
      cleared: number
      alerts: string[]
      questions: string[]
      flag: boolean
      version: number
    }>(`
      ${INSTALL_PRELUDE}
      await install('${await probeZip(1)}')
      r.listed = [_addons.isEnabled('probe')]
      addProbe()
      r.looks = [lookProbe()]
      await state.ctx.api.execTool(state.ctx, 'material.new()')
      r.steps = [steps()]

      await uninstall()
      r.listed.push(_addons.idmap.has('probe'), (await _addons.storage.list()).includes('probe'))
      r.looks.push(lookProbe())
      r.steps.push(steps())
      r.cleared = globalThis.probeCleared

      await install('${await probeZip(2)}')
      r.version = probe().version
      r.looks.push(lookProbe())
      r.flag = state.settings.addonSettings.probe.enabled
      r.alerts = alerts
      r.questions = questions
    `)
    expect(r.error).toBeUndefined()
    expect(r.alerts).toEqual([])
    expect(r.listed).toEqual([true, false, false])
    expect(r.looks).toEqual([
      {cls: 'ProbeData', value: 7, extra: 5},
      {cls: 'MissingDataBlock'},
      {cls: 'ProbeData', value: 7, extra: 5},
    ])
    expect(r.steps[0]).toEqual(['material.new'])
    expect(r.steps[1]).toEqual(['app.__load_file'])
    expect(r.cleared).toBe(1)
    expect(r.questions).toEqual([expect.stringMatching(/"Probe".*undo history/)])
    expect(r.version).toBe(2)
    expect(r.flag).toBe(true)
  }, 130000)

  test('an addon that is off can be uninstalled, and undo does not look for it', async () => {
    const r = run<{had: string[]; steps: string[]; look: unknown; after: unknown; flag: boolean; alerts: string[]}>(`
      ${INSTALL_PRELUDE}
      await install('${await probeZip(1)}')
      addProbe()
      await toggle('probe', false)
      r.had = steps()
      await uninstall()
      r.steps = steps()
      await stack().undo().catch(() => {})
      r.look = lookProbe()
      await install('${await probeZip(1)}')
      r.after = lookProbe()
      r.flag = state.settings.addonSettings.probe.enabled
      r.alerts = alerts
    `)
    expect(r.error).toBeUndefined()
    expect(r.had).toHaveLength(1)
    expect(r.had).not.toContain('app.__load_file')
    expect(r.steps).toEqual(['app.__load_file'])
    expect(r.look).toEqual({cls: 'MissingDataBlock'})
    expect(r.after).toEqual({cls: 'ProbeData', value: 7, extra: 5})
    expect(r.flag).toBe(true)
    expect(r.alerts).toEqual([])
  }, 130000)

  test('an addon that is needed for the command line is turned on', async () => {
    const r = run<{enabled: boolean; look: unknown; argv: string[]; steps: string[]}>(`
      ${INSTALL_PRELUDE}
      await install('${await probeZip(1)}')
      addProbe()
      await toggle('probe', false)
      const mod = await import(new URL('../build/entry_point.js', document.baseURI).href)
      // the array that getAppArgv returns, without what the test harness would run again
      const own = state.arguments.splice(0, Infinity, '--probe')
      await mod.handleNodeArguments()
      r.enabled = _addons.isEnabled('probe')
      r.look = lookProbe()
      r.argv = [...globalThis.probeArgv]
      state.arguments.splice(0, 1, ...own)
      r.steps = steps()
    `)
    expect(r.error).toBeUndefined()
    expect(r.enabled).toBe(true)
    expect(r.look).toEqual({cls: 'ProbeData', value: 7, extra: 5})
    expect(r.argv).toEqual(['--probe'])
    expect(r.steps).toEqual(['app.__load_file'])
  }, 130000)
})

describeOnce('projects from two versions of an addon', () => {
  test('both keep their data when they are opened and saved while the addon is off', async () => {
    const r = run<{looks: unknown[]; off: unknown[]; records: number[]; alerts: string[]}>(`
      ${INSTALL_PRELUDE}
      const open = (bytes) => state.loadFile(new Uint8Array(bytes).buffer)
      const records = (bytes) => new TextDecoder('latin1').decode(new Uint8Array(bytes)).split('dsch').length - 1
      const see = () => {
        const mode = state.ctx.scene.toolmodes.find((m) => /ProbeMode/.test(m._origClsname || m.constructor.name))
        return [lookProbe(), {cls: mode.constructor.name, size: mode.size, label: mode.label}]
      }
      const addMode = () => {
        state.ctx.scene.switchToolMode('probe')
        state.ctx.scene.toolmode.size = 9
        state.ctx.scene.toolmode.label = 'kept'
      }

      await install('${await probeZip(1)}')
      addProbe()
      const twin = new (probe().ProbeData)()
      twin.name = 'ProbeTwin'
      twin.value = 8
      state.datalib.add(twin)
      addMode()
      const first = save()
      await uninstall()
      await install('${await probeZip(2)}')
      open(await state.createFile({save_screen: true, save_library: true}))
      state.datalib.get('ProbeTest').extra = 6
      addMode()
      const second = save()
      r.records = [records(first), records(second)]
      await toggle('probe', false)

      r.off = []
      const saved = []
      // the second file is opened in between, so that each of them meets the layouts of the other
      for (const bytes of [first, second, first, second]) {
        open(bytes)
        r.off.push(see())
        // the copy is saved from a copy
        open(save())
        saved.push(save())
        r.records.push(records(saved.at(-1)))
      }

      await toggle('probe', true)
      r.looks = [see(), state.datalib.get('ProbeTwin').value]
      for (const bytes of saved) {
        open(bytes)
        r.looks.push(see(), state.datalib.get('ProbeTwin').value)
      }
      r.records.push(records(save()))
      r.alerts = alerts
    `)
    expect(r.error).toBeUndefined()
    expect(r.alerts).toEqual([])

    const missingFirst = [{cls: 'MissingDataBlock'}, {cls: 'MissingToolMode', size: 9}]
    const missingSecond = [{cls: 'MissingDataBlock'}, {cls: 'MissingToolMode', size: 9, label: 'kept'}]
    expect(r.off).toEqual([missingFirst, missingSecond, missingFirst, missingSecond])

    // the fields that the first version does not have get their defaults
    const first = [
      {cls: 'ProbeData', value: 7, extra: 5},
      {cls: 'ProbeMode', size: 9, label: 'new'},
    ]
    const second = [
      {cls: 'ProbeData', value: 7, extra: 6},
      {cls: 'ProbeMode', size: 9, label: 'kept'},
    ]
    expect(r.looks).toEqual([second, 8, first, 8, second, 8, first, 8, second, 8])

    // each of the two blocks has a record, and only where the layouts differ
    expect(r.records.slice(0, 2)).toEqual([0, 0])
    expect(r.records.at(-1)).toBe(0)
    expect(Math.max(...r.records)).toBe(2)
  }, 130000)
})

describeOnce('mounting a second app instance', () => {
  test('it leaves the addons and the open project as they are', () => {
    const storage = tempDir()
    const settings = JSON.stringify(Path.join(storage, 'settings.json'))
    const r = run<{looks: Look[]; steps: number[]; stored: boolean; second: boolean}>(
      `
      const fs = require('fs')
      await toggle('leafmesh', true)
      addLeafMesh()
      r.looks = [look('leafmesh')]
      r.steps = [stack().length]

      const json = JSON.parse(fs.readFileSync(${settings}, 'utf-8'))
      json.addonSettings.leafmesh.enabled = false
      fs.writeFileSync(${settings}, JSON.stringify(json))

      const mod = await import(new URL('../build/entry_point.js', document.baseURI).href)
      const host = document.createElement('div')
      document.body.appendChild(host)
      const second = (await mod.mountFaberLeaf(host, {activate: false})).state
      r.looks.push(look('leafmesh'))
      r.steps.push(stack().length)
      r.second = second.settings.addonSettings.leafmesh.enabled
      second.settings.save()
      r.stored = JSON.parse(fs.readFileSync(${settings}, 'utf-8')).addonSettings.leafmesh.enabled
    `,
      storage
    )
    expect(r.error).toBeUndefined()
    expect(r.looks).toEqual([ON, ON])
    expect(r.steps[1]).toBe(r.steps[0])
    expect(r.second).toBe(true)
    expect(r.stored).toBe(false)
  }, 130000)
})

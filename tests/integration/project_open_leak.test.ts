/**
 * Opening a project releases the one that was open: its screen, scene and mesh can
 * be garbage collected.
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
  /** For each project that was replaced, the parts of it that are still in memory. */
  alive: string[][]
}

const EVAL = `(async () => {
  const r = {alive: []}
  globalThis.__evalTestResult = r

  try {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    const file = _appstate.createFile({save_toolstack: false, save_screen: true, compress: false})
    const projects = []

    for (let i = 0; i < 4; i++) {
      const {scene, object} = _appstate.ctx
      projects.push({
        screen: new WeakRef(_appstate.screen),
        scene : new WeakRef(scene),
        mesh  : new WeakRef(object.data),
      })
      _appstate.loadFile(file.slice(0))
      // long enough for the editors in background tabs to build their headers
      await wait(1500)
    }

    // the message bus drops dead subscribers every five seconds
    for (let i = 0; i < 40; i++) {
      gc()
      r.alive = projects.map((project) => Object.keys(project).filter((key) => project[key].deref()))
      if (r.alive[1].length + r.alive[2].length === 0) {
        break
      }
      await wait(500)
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
  console.warn('[project_open_leak] skipped: needs NW.js and the app bundle')
}

const describeRun = canRun ? describe : describe.skip

describeRun.each(backendTable(backends))('opening one project after another (%s)', (backend) => {
  let result: EvalResult

  beforeAll(() => {
    const args = [
      '--js-flags=--expose-gc',
      '--app-storage-dir',
      fs.mkdtempSync(Path.join(os.tmpdir(), 'openleak-')),
      '--headless',
      '--no-devtools',
      '--backend',
      backend,
      '--gen-scene',
      'litemesh-cube',
      '--scene-arg',
      'subdiv=2',
      '--eval',
      EVAL,
    ]
    const dump = bootDump(nwExe!, args, {tmpPrefix: 'openleak-'}) as {evalResult?: EvalResult}
    if (dump.evalResult === undefined) {
      throw new Error('dump has no evalResult')
    }
    if (dump.evalResult.error) {
      throw new Error(dump.evalResult.error)
    }
    result = dump.evalResult
  }, 130000)

  // The first and the latest replaced project can stay in memory, which does not add up over a session
  test('the projects in between are released', () => {
    expect(result.alive.slice(1, 3)).toEqual([[], []])
  })
})

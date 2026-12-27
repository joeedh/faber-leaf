/**
 * Opening a project that was saved with its tool stack (File > Save with the
 * tool stack included).
 *
 * 1. The tools have to load as their own classes, even when the app has not
 *    saved a tool stack since it started.
 *    `examples/brush_asymmetric_toolstack.wproj` holds two sculpting strokes.
 * 2. A tool that this build does not have, because its addon is off or the tool
 *    was removed, has to survive a re-save and refuse undo and redo. The test
 *    makes such a tool: it registers one, saves, and unregisters it.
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
const FIXTURE = Path.join(REPO_ROOT, 'examples', 'brush_asymmetric_toolstack.wproj')

/** One entry of the tool stack, as the app holds it. */
interface ToolProbe {
  cls: string
  origClsname: string | null
  line: string
  /** Each input's name, class and saved value. */
  inputs: string[]
}

interface Result {
  ok: boolean
  error?: string
  /** The example file. */
  example?: ToolProbe[]
  /** The stack with the test's own tool: while it is registered, then without it. */
  known?: ToolProbe[]
  missing?: ToolProbe[]
  missingResaved?: ToolProbe[]
  /** The re-saved file, once the tool is registered again. */
  restored?: ToolProbe[]
  undo?: {error: string | null; curBefore: number; curAfter: number}
  redo?: {error: string | null; curBefore: number; curAfter: number}
  /** Errors that reached the window, such as one thrown by a panel's update. */
  uncaught?: string[]
}

function evalExpr(dir: string): string {
  return `(async () => {
  const uncaught = []
  const note = (e) => uncaught.push(String((e.error ?? e.reason ?? e).message ?? e))
  addEventListener('error', note)
  addEventListener('unhandledrejection', note)
  try {
    const nodefs = require('fs')
    const readAB = (p) => {
      const b = nodefs.readFileSync(p)
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)
    }
    const settle = () => new Promise((accept) => setTimeout(accept, 1000))
    const probe = () =>
      [..._appstate.toolstack].map((tool) => ({
        cls        : tool.constructor.name,
        origClsname: tool._origClsname ?? null,
        line       : tool._origClsname ? tool.genToolString() : '',
        inputs     : Object.entries(tool.inputs).map(([k, prop]) => {
          const value = prop.getValue()
          const text = value?.length !== undefined && typeof value !== 'string' ? 'length ' + value.length : String(value)
          return k + ' ' + prop.constructor.name + ' ' + text
        }),
      }))
    const attempt = async (run) => {
      const curBefore = _appstate.toolstack.cur
      let error = null
      try {
        await run()
      } catch (e) {
        error = e.name + ': ' + e.message
      }
      return {error, curBefore, curAfter: _appstate.toolstack.cur}
    }

    const load = async (path) => {
      _appstate.loadFile(readAB(path))
      await settle()
      return probe()
    }
    const save = (name) => {
      const path = require('path').join(${JSON.stringify(dir)}, name)
      const buf = _appstate.createFile({save_toolstack: true, save_screen: true, compress: false})
      nodefs.writeFileSync(path, Buffer.from(new Uint8Array(buf)))
      return path
    }

    const example = await load(${JSON.stringify(FIXTURE)})

    const api = [..._addons.idmap.values()].find((record) => record.enabled).addonAPI
    const {ToolOp, IntProperty} = api.toolop
    class SavedStackTestOp extends ToolOp {
      static tooldef() {
        return {uiname: 'Test', toolpath: 'test.saved_stack', inputs: {count: new IntProperty(1)}, outputs: {}}
      }
      undoPre() {}
      undo() {}
      exec() {}
    }

    api.register(SavedStackTestOp)
    const op = new SavedStackTestOp()
    op.inputs.count.setValue(7)
    await _appstate.toolstack.execTool(_appstate.ctx, op)
    const known = probe()
    const saved = save('saved.wproj')

    api.unregister(SavedStackTestOp)
    const missing = await load(saved)

    const stack = _appstate.toolstack
    const index = stack.findIndex((tool) => tool._origClsname)
    stack.cur = index
    const undo = await attempt(() => stack.undo())
    stack.cur = index - 1
    const redo = await attempt(() => stack.redo())
    stack.cur = stack.length - 1

    const resaved = save('resaved.wproj')
    const missingResaved = await load(resaved)

    // a new session has no schema left over from the unknown tool
    api.nstructjs.unregister(api.nstructjs.manager.struct_cls.SavedStackTestOp)
    api.register(SavedStackTestOp)
    const restored = await load(resaved)

    globalThis.__evalTestResult = {ok: true, example, known, missing, missingResaved, restored, undo, redo, uncaught}
  } catch (e) {
    globalThis.__evalTestResult = {ok: false, error: String(e && e.stack || e), uncaught}
  }
})()`
}

const nwExe = resolveNwjsExe()
const canRun = isDefaultBackendPass() && nwExe !== undefined && fs.existsSync(BUNDLE) && fs.existsSync(FIXTURE)
if (!canRun && isDefaultBackendPass()) {
  // eslint-disable-next-line no-console
  console.warn('[saved_tool_stack] skipped: needs NW.js, the app bundle and the example file')
}

const describeRun = canRun ? describe : describe.skip

describeRun('opening a project saved with its tool stack', () => {
  let result: Result

  beforeAll(() => {
    const dir = fs.mkdtempSync(Path.join(os.tmpdir(), 'savedtools-'))
    const args = [
      '--app-storage-dir',
      Path.join(dir, 'storage'),
      '--headless',
      '--no-devtools',
      '--gen-scene',
      'empty',
      '--eval',
      evalExpr(dir),
    ]
    const dump = bootDump(nwExe!, args, {tmpPrefix: 'savedtools-', timeout: 240000}) as {evalResult?: Result}
    if (dump.evalResult === undefined) {
      throw new Error('dump has no evalResult')
    }
    result = dump.evalResult
  }, 260000)

  test('every file opens without an error', () => {
    expect(result.error).toBeUndefined()
    expect(result.ok).toBe(true)
    expect(result.uncaught).toEqual([])
  })

  test('the tools of the example load as their own classes', () => {
    expect(result.example!.map((tool) => tool.cls)).toEqual(['RootLoadFileOp', 'SculptPaintOp', 'SculptPaintOp'])
    expect(result.example![2].inputs).toContain('samples PaintSampleProperty length 5')
  })

  test('an unknown tool becomes a MissingToolOp that keeps the name and the inputs', () => {
    expect(result.known!.at(-1)).toMatchObject({cls: 'SavedStackTestOp', inputs: ['count IntProperty 7']})
    expect(result.missing!.at(-1)).toEqual({
      cls        : 'MissingToolOp',
      origClsname: 'SavedStackTestOp',
      line       : 'Missing tool: SavedStackTestOp',
      inputs     : ['count IntProperty 7'],
    })
  })

  test('a re-save keeps the unknown tool, and it loads as itself once it is registered again', () => {
    expect(result.missingResaved).toEqual(result.missing)
    expect(result.restored).toEqual(result.known)
  })

  test('undo and redo of an unknown tool are refused, and the stack stays where it was', () => {
    for (const step of [result.undo!, result.redo!]) {
      expect(step.error).toBe('ToolRefusedError: This version of the app does not have the tool SavedStackTestOp')
      expect(step.curAfter).toBe(step.curBefore)
    }
  })
})

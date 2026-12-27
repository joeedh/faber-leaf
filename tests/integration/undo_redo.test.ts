/**
 * Undo and redo of app tools, in one headless boot of the real app.
 *
 * Undoing `material.new` or `image.load` reloads the whole document, so their
 * redo works only if the locked context the tool kept finds the new document
 * (`saveProperty` and `loadProperty` in scripts/core/context.ts).
 *
 * Prerequisites (else self-skips, logged): a resolvable NW.js and the app
 * bundle (`build/entry_point.js`, `pnpm build`).
 */

import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import Path from 'node:path'
import {fileURLToPath} from 'node:url'
import {isolatedProfileArgs} from './nwjs_boot'
import {isDefaultBackendPass} from './split'

const __filename = fileURLToPath(import.meta.url)
const REPO_ROOT = Path.resolve(Path.dirname(__filename), '../..')
const BUNDLE = Path.join(REPO_ROOT, 'build', 'entry_point.js')

/** What a tool changes, read before it runs, after it, after undo and after redo. */
interface Step {
  before: string
  after: string
  undone: string
  redone: string
}

interface EvalResult {
  error?: string
  steps: Record<string, Step>
  /** Warnings the context logged about properties it does not know how to save. */
  unknownData: string[]
  /** What a locked context gives for a property that is null. */
  lockedNull: unknown
}

const EVAL = `(async () => {
  const r = {steps: {}, unknownData: []}
  globalThis.__evalTestResult = r
  const warn = console.warn
  console.warn = (...args) => {
    const line = args.map(String).join(' ')
    if (line.includes('unknown data in ToolContext')) r.unknownData.push(line)
    warn.apply(console, args)
  }

  try {
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
    // undo can replace the toolstack's document, so nothing is kept across a step
    const ctx = () => _appstate.ctx
    const stackUndo = () => _appstate.toolstack.undo()
    const stackRedo = () => _appstate.toolstack.redo()
    const step = async (name, read, run, undo = stackUndo, redo = stackRedo) => {
      const s = (r.steps[name] = {before: read()})
      await run()
      await sleep(100)
      s.after = read()
      await undo()
      await sleep(100)
      s.undone = read()
      await redo()
      await sleep(100)
      s.redone = read()
    }
    const exec = (path) => ctx().api.execTool(ctx(), path)
    const names = (blocks) => Array.from(blocks).map((block) => block.name).join(',')

    await step('material', () => names(ctx().datalib.material), () => exec('material.new()'))

    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 4
    await step('image', () => names(ctx().datalib.image), () => {
      const tool = ctx().api.createTool(ctx(), 'image.load()')
      tool.inputs.dataURL.setValue(canvas.toDataURL())
      tool.inputs.fileName.setValue('px.png')
      tool.inputs.dataPath.setValue('')
      return _appstate.toolstack.execTool(ctx(), tool)
    })

    const selected = () => Array.from(ctx().scene.objects.selected).map((ob) => ob.lib_id).join(',')
    await step('select', selected, () => {
      const other = Array.from(ctx().scene.objects).find((ob) => !ctx().scene.objects.selected.has(ob))
      return exec('object.selectone(objectId=' + other.lib_id + ' setActive=true mode=UNIQUE)')
    })

    const lastId = () => Array.from(ctx().scene.objects).pop().lib_id
    await step('deselect', selected, () => exec('object.selectone(objectId=' + lastId() + ' mode=SUB)'))
    await step('add', selected, () => exec('object.selectone(objectId=' + lastId() + ' mode=ADD)'))

    const firstId = () => Array.from(ctx().scene.objects)[0].lib_id
    const editMenu = (label) => {
      const editor = _appstate.screen.sareas.map((sarea) => sarea.area).find((area) => area._editMenuDef)
      editor.buildEditMenu()
      return editor._editMenuDef.find((item) => item[0] === label)[1]()
    }
    await step(
      'edit menu',
      selected,
      () => exec('object.selectone(objectId=' + firstId() + ' setActive=true mode=UNIQUE)'),
      () => editMenu('Undo'),
      () => editMenu('Redo')
    )

    const places = () =>
      Array.from(ctx().scene.objects)
        .map((ob) => Array.from(ob.inputs.loc.getValue()).slice(0, 3).map((f) => f.toFixed(3)).join(' '))
        .join(',')
    await step('translate', places, async () => {
      const view = ctx().view3d
      const point = (type, u, v) =>
        document.body.dispatchEvent(
          new PointerEvent(type, {
            bubbles    : true,
            composed   : true,
            pointerId  : 1,
            pointerType: 'mouse',
            isPrimary  : true,
            buttons    : type === 'pointerdown' ? 1 : 0,
            clientX    : view.pos[0] + view.size[0] * u,
            clientY    : view.pos[1] + view.size[1] * v,
          })
        )
      await exec("view3d.translate(selmask='OBJECT')")
      for (const u of [0.5, 0.6, 0.7]) {
        point('pointermove', u, 0.6)
        await sleep(20)
      }
      point('pointerdown', 0.7, 0.6)
      point('pointerup', 0.7, 0.6)
    })

    const objects = () => names(ctx().scene.objects)
    await step('delete', objects, () => exec('object.delete_selected()'))

    Object.defineProperty(ctx(), 'nullProp', {value: null, configurable: true})
    r.lockedNull = ctx().toLocked().nullProp
    delete ctx().nullProp
  } catch (error) {
    r.error = String((error && error.stack) || error)
  } finally {
    console.warn = warn
  }
})()`

function resolveNwjsExe(): string | undefined {
  try {
    const exe = execFileSync(
      'node',
      ['-e', "require('nw').findpath().then(p=>process.stdout.write(p),()=>process.exit(1))"],
      {cwd: REPO_ROOT, encoding: 'utf-8'}
    ).trim()
    return exe && fs.existsSync(exe) ? exe : undefined
  } catch {
    return undefined
  }
}

function probe(nwExe: string): EvalResult {
  const out = Path.join(fs.mkdtempSync(Path.join(os.tmpdir(), 'undoredo-')), 'dump.json')

  execFileSync(
    nwExe,
    [
      REPO_ROOT,
      ...isolatedProfileArgs(),
      '--apptest-headless',
      '--no-devtools',
      '--backend',
      'wasm',
      '--gen-scene',
      'litemesh-cube',
      '--scene-arg',
      'subdiv=2',
      `--eval=${EVAL}`,
      '--dump',
      out,
      '--exit',
    ],
    {cwd: REPO_ROOT, encoding: 'utf-8', stdio: 'pipe', timeout: 90000}
  )

  if (!fs.existsSync(out)) {
    throw new Error(`dump not written to ${out}`)
  }

  const dump = JSON.parse(fs.readFileSync(out, 'utf-8')) as {evalResult?: EvalResult}

  if (!dump.evalResult) {
    throw new Error('eval did not report back (see harness stderr for the throw)')
  }

  return dump.evalResult
}

const nwExe = resolveNwjsExe()
const haveBundle = fs.existsSync(BUNDLE)
const canRun = !!nwExe && haveBundle && isDefaultBackendPass()

const maybe = canRun ? describe : describe.skip

if (!canRun) {
  const why = [
    !nwExe && 'nw not resolvable (nwjs/ workspace)',
    !haveBundle && `app bundle missing (${Path.relative(REPO_ROOT, BUNDLE)}; run pnpm build)`,
  ]
    .filter(Boolean)
    .join('; ')
  // eslint-disable-next-line no-console
  console.warn(`[undo-redo] skipped: ${why}`)
}

maybe('undo and redo of app tools (headless)', () => {
  let result: EvalResult

  beforeAll(() => {
    result = probe(nwExe!)
  }, 120000)

  test('every step ran', () => {
    expect(result.error).toBeUndefined()
  })

  test.each(['material', 'image', 'select', 'deselect', 'add', 'edit menu', 'translate', 'delete'])('%s', (name) => {
    const step = result.steps[name]
    expect(step.after).not.toBe(step.before)
    expect(step.undone).toBe(step.before)
    expect(step.redone).toBe(step.after)
  })

  test('the context knows how to save each of its properties', () => {
    expect(result.unknownData).toEqual([])
    expect(result.lockedNull).toBeNull()
  })
})

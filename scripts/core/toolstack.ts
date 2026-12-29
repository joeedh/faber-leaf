import {ToolMacro, ToolOp, ToolStack, UndoFlags, reportIfRefused} from '../path.ux/scripts/pathux.js'
import type {
  AnyToolHandler,
  DataAPI,
  ToolOpAny,
  ToolStartOptions,
  IToolOpConstructor,
} from '../path.ux/scripts/pathux.js'
import type {StructReader} from '../path.ux/scripts/util/nstructjs.js'
import type {ToolContext} from './context.js'
import {clearUndoStorage} from './undo_storage.js'

/**
 * Registers every tool of `api` with nstructjs. path.ux does that only when it saves
 * a tool stack, so a stack loaded before any save would find none of its classes.
 */
export function registerToolStructs(api: DataAPI): void {
  for (const registry of api.registries) {
    for (const cls of registry.classes) {
      cls._regWithNstructjs(cls)
    }
  }
}

/**
 * The tools that were read from a file and have not run since. A file holds a
 * tool's inputs and outputs but not what the tool needs to undo itself.
 */
const notRunSinceLoad = new WeakSet<ToolOpAny>()

/**
 * Until `tool`, which was read from a file, has run again, makes it refuse undo
 * and rerun, and makes its redo run it.
 */
function trackLoadedTool(tool: ToolOpAny): void {
  const {historyPreflight, redo, undoPre} = tool
  notRunSinceLoad.add(tool)

  tool.historyPreflight = (...[ctx, action]: Parameters<typeof historyPreflight>) => {
    const refusal = historyPreflight.call(tool, ctx, action)
    if (refusal || !notRunSinceLoad.has(tool) || (action !== 'undo' && action !== 'rerun')) {
      return refusal
    }
    return {reason: 'This step was made before the project was opened, so it cannot be undone'}
  }

  // a tool's own redo may need data from when it last ran, and ToolOp's runs it
  tool.redo = (ctx: ToolContext) => (notRunSinceLoad.has(tool) ? ToolOp.prototype.redo : redo).call(tool, ctx)

  // every way to run a tool starts here
  tool.undoPre = (ctx: ToolContext) => {
    notRunSinceLoad.delete(tool)
    return undoPre.call(tool, ctx)
  }
}

/** Gives `tool` the inputs that its class has gained since the file it was read from was saved. */
function addMissingInputs(tool: ToolOpAny): void {
  // a macro's inputs are what is left over from the tools in it
  if (tool instanceof ToolMacro) {
    return
  }

  const {inputs} = (tool.constructor as IToolOpConstructor)._getFinalToolDef()
  for (const key in inputs) {
    if (!(key in tool.inputs)) {
      tool.inputs[key] = inputs[key].copy()
    }
  }
}

export interface AppToolStartOptions extends ToolStartOptions {
  /** The press that starts a drag, for a tool that is not given it as its event. */
  press?: PointerEvent
}

const HELD_EVENTS = ['pointermove', 'pointerup', 'pointercancel'] as const

/**
 * Keeps what the pointer of `press` does until the returned function is called, which returns
 * the events. A drag may have to wait for an earlier tool, and hears nothing before it starts.
 */
function holdPointer(press: PointerEvent): () => PointerEvent[] {
  const held: PointerEvent[] = []
  const hear = (e: PointerEvent): void => {
    if (e.pointerId === press.pointerId) {
      held.push(e)
    }
  }
  for (const type of HELD_EVENTS) {
    window.addEventListener(type, hear, true)
  }

  return () => {
    for (const type of HELD_EVENTS) {
      window.removeEventListener(type, hear, true)
    }
    return held
  }
}

/** Returns the held events of a drag that has not started, and stops holding more. */
const heldPointers = new WeakMap<ToolOpAny, () => PointerEvent[]>()

/** Gives `handler` the events that came before it started. */
function replayPointer(handler: AnyToolHandler, held: PointerEvent[]): void {
  for (const e of held) {
    if (handler.ended) {
      return
    }
    if (e.type === 'pointermove') {
      handler.on_pointermove?.(e)
    } else if (e.type === 'pointerup') {
      handler.on_pointerup?.(e)
    } else if (handler.on_pointercancel) {
      handler.on_pointercancel(e)
    } else {
      handler.on_cancel(e)
    }
  }
}

/**
 * The app's undo stack. Adds these things to path.ux's ToolStack: the undo
 * memory limit follows AppSettings, every edit bumps `state.changeId` so the
 * autosave dirty gate fires, trimming the stack nudges the GC, a refused undo,
 * redo or rerun shows its reason to the user, a step read from a file refuses
 * undo until it has run again, a drag gets the pointer events that came while it
 * waited for an earlier tool, and a reset clears the undo data that addons keep
 * outside their tools.
 */
export class AppToolStack extends ToolStack<ToolContext> {
  /** Pending until the last press has started its drag, and if the pointer has lifted by
   * then, until that drag has ended. */
  private _pressed: Promise<void> | undefined

  constructor(ctx?: ToolContext) {
    super(ctx)

    this.enforceMemLimit = true
    this.memLimit = 512 * 1024 * 1024
  }

  override loadSTRUCT(reader: StructReader<this>): void {
    super.loadSTRUCT(reader)

    for (const tool of this) {
      addMissingInputs(tool)
      trackLoadedTool(tool)
    }
  }

  override reset(ctx?: ToolContext): void {
    super.reset(ctx)
    clearUndoStorage()
  }

  /** Empties the stack but keeps the undo storage, which every app instance on the page shares. */
  dropSteps(ctx?: ToolContext): void {
    super.reset(ctx)
  }

  _syncSettings(ctx: ToolContext = this.ctx): this {
    const settings = ctx.settings

    this.enforceMemLimit = settings.limitUndoMem
    this.memLimit = settings.undoMemLimit * 1024 * 1024
    return this
  }

  /** Mark the document changed so the autosave dirty gate fires. */
  _markChanged(ctx: ToolContext = this.ctx): void {
    const state = ctx?.state
    if (state) {
      state.changeId++
    }
  }

  override limitMemory(limit?: number, ctx?: ToolContext): number {
    const mem = (this.calcMemSize(ctx as never) / 1024 / 1024).toFixed(3) + 'mb'
    // eslint-disable-next-line no-console
    console.warn('Toolstack Memory:', mem)

    window.setTimeout(() => {
      // garbage collect if we have access to it
      ;(window as unknown as {gc?: () => void}).gc?.()
    })

    return super.limitMemory(limit, ctx as never)
  }

  override async execTool(
    ctx: ToolContext,
    toolop: ToolOpAny,
    event?: PointerEvent,
    options?: AppToolStartOptions
  ): Promise<void> {
    this._syncSettings(ctx)

    const press = options?.press ?? event
    if (press) {
      await this._execPress(ctx, toolop, press, event, options)
    } else {
      await super.execTool(ctx, toolop, event, options)
    }

    if (!(this.getToolUndoFlag(toolop) & UndoFlags.NO_UNDO)) {
      this._markChanged(ctx)
    }
  }

  /** Runs a tool that `press` started, after an earlier press that has already lifted. */
  private async _execPress(
    ctx: ToolContext,
    toolop: ToolOpAny,
    press: PointerEvent,
    event?: PointerEvent,
    options?: AppToolStartOptions
  ): Promise<void> {
    const release = holdPointer(press)
    heldPointers.set(toolop, release)

    const earlier = this._pressed
    const run = async () => {
      if (earlier) {
        await earlier
      }
      try {
        await super.execTool(ctx, toolop, event, options)
      } finally {
        release()
        heldPointers.delete(toolop)
      }
    }

    const started = run()
    const pressed = started
      .then(
        () => {
          const handler = this.gestureOf(toolop)
          return handler?.ended ? handler.done : undefined
        },
        () => {}
      )
      .then(() => {
        if (this._pressed === pressed) {
          this._pressed = undefined
        }
      })
    this._pressed = pressed
    await started
  }

  override onGestureStart(op: ToolOpAny, handler: AnyToolHandler): void {
    super.onGestureStart(op, handler)

    const release = heldPointers.get(op)
    if (release) {
      // replayed under the lock, so that no other tool runs before the drag has caught up
      const {start} = handler
      handler.start = async (ctx, how) => {
        await start.call(handler, ctx, how)
        replayPointer(handler, release())
      }
    }
  }

  override async execOrRedo(ctx: ToolContext, tool: ToolOpAny, compareInputs = false): Promise<boolean> {
    if (this.headOp && notRunSinceLoad.has(this.headOp)) {
      // it would undo the head first
      await this.execTool(ctx, tool)
      return true
    }

    this._syncSettings(ctx)
    const pushed = await super.execOrRedo(ctx, tool as AppToolStack[number], compareInputs)
    this._markChanged(ctx)
    return pushed
  }

  override async foldOrExec(ctx: ToolContext, toolop: ToolOpAny): Promise<boolean> {
    if (this.headOp && notRunSinceLoad.has(this.headOp)) {
      // folded into the head, the edit could not be undone
      await this.execTool(ctx, toolop)
      return true
    }

    this._syncSettings(ctx)
    const pushed = await super.foldOrExec(ctx, toolop)
    this._markChanged(ctx)
    return pushed
  }

  override async undo(): Promise<void> {
    this._syncSettings()
    const before = this.cur
    await this._reportRefusal(super.undo())

    if (this.cur !== before) {
      this._markChanged()
    }
  }

  override async redo(): Promise<void> {
    this._syncSettings()
    const before = this.cur
    await this._reportRefusal(super.redo())

    if (this.cur !== before) {
      this._markChanged()
    }
  }

  override async rerun(tool?: this[0]): Promise<void> {
    await this._reportRefusal(super.rerun(tool))
  }

  /** Shows the reason if `step` was refused, and still throws it to the caller. */
  private async _reportRefusal(step: Promise<void>): Promise<void> {
    try {
      await step
    } catch (error) {
      reportIfRefused(error, this.ctx)
      throw error
    }
  }

  private getToolUndoFlag(toolop: ToolOpAny): number {
    if (toolop.undoflag !== undefined) {
      return toolop.undoflag
    }
    const cls = toolop.constructor as unknown as IToolOpConstructor
    return cls.tooldef().undoflag ?? 0
  }
}

import {ToolOp, ToolStack, UndoFlags, reportIfRefused} from '../path.ux/scripts/pathux.js'
import type {DataAPI, ToolOpAny, ToolStartOptions, IToolOpConstructor} from '../path.ux/scripts/pathux.js'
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

/**
 * The app's undo stack. Adds these things to path.ux's ToolStack: the undo
 * memory limit follows AppSettings, every edit bumps `state.changeId` so the
 * autosave dirty gate fires, trimming the stack nudges the GC, a refused undo,
 * redo or rerun shows its reason to the user, a step read from a file refuses
 * undo until it has run again, and a reset clears the undo data that addons keep
 * outside their tools.
 */
export class AppToolStack extends ToolStack<ToolContext> {
  constructor(ctx?: ToolContext) {
    super(ctx)

    this.enforceMemLimit = true
    this.memLimit = 512 * 1024 * 1024
  }

  override loadSTRUCT(reader: StructReader<this>): void {
    super.loadSTRUCT(reader)

    for (const tool of this) {
      trackLoadedTool(tool)
    }
  }

  override reset(ctx?: ToolContext): void {
    super.reset(ctx)
    clearUndoStorage()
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
    options?: ToolStartOptions
  ): Promise<void> {
    this._syncSettings(ctx)
    await super.execTool(ctx, toolop, event, options)

    if (!(this.getToolUndoFlag(toolop) & UndoFlags.NO_UNDO)) {
      this._markChanged(ctx)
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

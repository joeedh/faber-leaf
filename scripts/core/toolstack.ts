import {ToolStack, UndoFlags, reportIfRefused} from '../path.ux/scripts/pathux.js'
import type {DataAPI, ToolOpAny, ToolStartOptions, IToolOpConstructor} from '../path.ux/scripts/pathux.js'
import type {ToolContext} from './context.js'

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
 * The app's undo stack. Adds four things to path.ux's ToolStack: the undo
 * memory limit follows AppSettings, every edit bumps `state.changeId` so the
 * autosave dirty gate fires, trimming the stack nudges the GC, and a refused
 * undo or redo shows its reason to the user.
 */
export class AppToolStack extends ToolStack<ToolContext> {
  constructor(ctx?: ToolContext) {
    super(ctx)

    this.enforceMemLimit = true
    this.memLimit = 512 * 1024 * 1024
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
    this._syncSettings(ctx)
    const pushed = await super.execOrRedo(ctx, tool as AppToolStack[number], compareInputs)
    this._markChanged(ctx)
    return pushed
  }

  override async foldOrExec(ctx: ToolContext, toolop: ToolOpAny): Promise<boolean> {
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

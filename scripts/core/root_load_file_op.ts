import {ArrayBufferProperty, ToolOp, UndoFlags} from '../path.ux/pathux'
import type {ToolContext} from './context'

/**
 * Root operator that loads a file. It has a module of its own because gen_default_file.ts
 * imports the editors, and the settings editor needs this class.
 */
export class RootLoadFileOp extends ToolOp<
  {
    fileBuffer: ArrayBufferProperty
  },
  {},
  ToolContext
> {
  constructor(buffer?: ArrayBuffer | SharedArrayBuffer) {
    super()

    if (buffer !== undefined) {
      this.inputs.fileBuffer.setValue(buffer as ArrayBuffer)
    }
  }

  // can only run in toolsys re-exec
  static canRun(ctx: ToolContext, toolop?: ToolOp) {
    return false
  }

  static tooldef() {
    return {
      undoflag: UndoFlags.IS_UNDO_ROOT | UndoFlags.NO_UNDO,
      uiname  : 'File Start',
      toolpath: 'app.__load_file',
      inputs: {
        fileBuffer: new ArrayBufferProperty(),
      },
    }
  }

  exec(ctx: ToolContext) {
    const {fileBuffer} = this.getInputs()
    if (fileBuffer.byteLength > 0) {
      ctx.state.loadFile(fileBuffer, {
        reset_toolstack: false,
        load_screen    : false,
        load_settings  : false,
        reset_context  : false,
      })
    }
  }
}
ToolOp.register(RootLoadFileOp)

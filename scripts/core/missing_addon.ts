/**
 * Placeholders that preserve serialized data referencing classes whose addon
 * isn't currently loaded.
 *
 * Goal: if a file references a DataBlock / ToolMode / CustomDataElem subclass
 * from an addon that's been disabled or uninstalled, the load path substitutes
 * a placeholder that stores the original class name + all the field values
 * deserialized via the file's schema. On the next save we re-emit those values
 * under the original class's struct id + schema. When the addon is enabled and
 * the file is loaded again, the data gets its real class back without loss.
 * `setAddonEnabled` in addon_toggle.ts does both for an open project.
 *
 * A saved schema needs a stand-in class in the global nstructjs manager, and the
 * manager ignores the real class while the stand-in is there. addon_toggle.ts
 * takes the stand-ins out before an addon is turned on.
 *
 * Two read mechanisms:
 *   1. MissingDataBlock — populated in `appstate.ts`'s explicit DataBlock
 *      load path; the bytes + class name are already in hand there. Stored
 *      as opaque bytes.
 *   2. MissingToolMode / MissingToolOp / OpaqueCustomDataElem — populated via the patched
 *      nstructjs `onUnknownClass` hook. The hook returns the placeholder
 *      class; nstructjs then walks the *file's* schema fields, depositing
 *      each value on the placeholder by name (so the placeholder carries
 *      the original data as dynamic properties). The matching
 *      `onSerializeUnknown` hook makes write_object emit the original
 *      class's struct id + schema, not the placeholder's. See plan §4.
 */

import {DataBlock, setMissingDataBlockType} from './lib_api.js'
import {nstructjs, ToolFlags, ToolOp} from '../path.ux/scripts/pathux.js'
import type {Refusal} from '../path.ux/scripts/pathux.js'
import type {StructLayouts} from './block_schemas'
import {ToolMode} from '../editors/view3d/view3d_toolmode.js'
import {MissingNode, MissingNodeSocket} from './graph.js'
import {registerDataAPI} from '../data_api/api_define_registry.js'

// Constructor for an addon's opaque custom-data placeholder, registered at
// addon-load time via `registerOpaqueCustomDataElem` so this module names no
// attribute base class of its own (see P8 plan §3).
let opaqueCustomDataElemCls: (new () => unknown) | null = null

/**
 * Called from an addon's `register(api)` hook to publish its opaque
 * custom-data placeholder class, and with null from `unregister()`. The class
 * must extend whatever attribute base that addon defines — core does not
 * reference one, to keep the `core-no-addons` layer rule clean. Nothing in the
 * tree calls this since P13 deleted the BREP; the hook stays because P10's
 * preserved-but-inert load path is what needs it.
 */
export function registerOpaqueCustomDataElem(cls: (new () => unknown) | null): void {
  opaqueCustomDataElemCls = cls
}

/**
 * The `DataBlock` base fields every block payload starts with, recovered from a
 * payload whose own class is unregistered. `lib_id` is the load-bearing one:
 * without it the placeholder is handed a fresh id and every inbound `DataRef`
 * dangles (plan §4.1).
 */
export interface RecoveredBlockHeader {
  lib_id: number
  lib_flag: number
  lib_users: number
  name: string
  lib_userData: string
}

/**
 * Shell class whose `structName` names `DataBlock`, so `read_object` looks the
 * *file's* `DataBlock` schema up by name and walks exactly the base-class prefix
 * that every block payload begins with, stopping before the subclass fields it
 * cannot interpret. Deliberately has no side effects in `loadSTRUCT` — this must
 * not build graph state, only report what the bytes say.
 */
class BlockHeaderShell {
  static structName = 'DataBlock'

  loadSTRUCT(reader: (obj: BlockHeaderShell) => void): void {
    reader(this)
  }
}

interface FileStructManager {
  structs: Record<string, unknown>
  read_object: (data: DataView, cls: unknown) => unknown
}

/**
 * Decode a block payload's `DataBlock` prefix. `istruct` must be the per-file
 * manager, so the fields are read under the schema the file was written with
 * rather than this build's — an older file whose `graph.Node` differed would
 * otherwise mis-decode silently.
 *
 * Returns undefined when the prefix cannot be trusted: a subclass that
 * redeclares a base field name moves it out of the prefix (`mergeScripts` keeps
 * the child's position), and a truncated or foreign payload throws. Callers fall
 * back to the pre-recovery behaviour rather than inventing an identity.
 */
export function recoverBlockHeader(istruct: unknown, bytes: Uint8Array): RecoveredBlockHeader | undefined {
  const manager = istruct as FileStructManager

  if (!manager?.structs || !('DataBlock' in manager.structs)) {
    return undefined
  }

  let header: Partial<RecoveredBlockHeader>
  try {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    header = manager.read_object(view, BlockHeaderShell) as Partial<RecoveredBlockHeader>
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn('could not recover the block header of an unknown block', error)
    return undefined
  }

  if (!Number.isInteger(header.lib_id) || header.lib_id! < 0 || typeof header.name !== 'string') {
    // eslint-disable-next-line no-console
    console.warn('recovered block header failed its sanity check', header)
    return undefined
  }

  return header as RecoveredBlockHeader
}

/**
 * Stand-in for a DataBlock whose class isn't registered (the addon that owned
 * it isn't loaded). Holds the raw on-disk bytes and the original class name so
 * appstate's writer can round-trip them on the next save, plus the `lib_id`
 * recovered from those bytes so inbound `DataRef`s still resolve to it.
 */
export class MissingDataBlock extends DataBlock {
  /** Original class name (e.g. "Mesh") that the load path tried to resolve. */
  _origClsname: string = ''

  /** Raw bytes that were intended for the original class's loadSTRUCT. */
  _origBytes: Uint8Array = new Uint8Array()

  /**
   * True when `_origBytes` came out of a file written before struct ids were
   * derived from struct names. Nested `abstract(...)` ids inside those bytes
   * belong to that file's registration-order id space and cannot be resolved
   * against this one; the save path warns rather than pretending otherwise.
   */
  _legacyStructIds: boolean = false

  /** The struct layouts that `_origBytes` was written with. */
  _origLayouts?: StructLayouts

  static blockDefine() {
    return {
      typeName   : 'MissingDataBlock',
      defaultName: 'Missing Addon Data',
      uiName     : 'Missing',
      flag       : 0,
      icon       : -1,
    }
  }

  static STRUCT = nstructjs.inlineRegister(
    this,
    `
MissingDataBlock {
  _origClsname     : string;
  _origBytes       : array(byte);
  _legacyStructIds : bool;
}
  `
  )

  /**
   * Helper used by appstate.ts during load when DataBlock.getClass returns
   * undefined. Builds a placeholder, copying the bytes out of the
   * just-read block-header so the writer can re-emit them.
   *
   * `header` is what `recoverBlockHeader` made of those same bytes. Passing it
   * is what keeps inbound `DataRef`s resolving; without it the block reaches
   * `BlockSet.push` with `lib_id === -1` and is renumbered.
   *
   * `legacyStructIds` says the source file predates name-derived struct ids —
   * see the field it sets.
   *
   * `layouts` are the struct layouts of the source file.
   */
  static fromUnknownBlock(
    clsname: string,
    bytes: Uint8Array,
    header?: RecoveredBlockHeader,
    legacyStructIds = false,
    layouts?: StructLayouts
  ): MissingDataBlock {
    const block = new MissingDataBlock()
    block._origClsname = clsname
    block._origBytes = new Uint8Array(bytes)
    block._legacyStructIds = legacyStructIds
    block._origLayouts = layouts
    block.name = header?.name ?? `Missing: ${clsname}`
    block.lib_type = clsname // pretend to be the original type for datalib bookkeeping

    if (header !== undefined) {
      block.lib_id = header.lib_id
      block.lib_flag = header.lib_flag
      block.lib_users = header.lib_users
    }

    return block
  }
}

DataBlock.register(MissingDataBlock)

// Library.loadSTRUCT needs the class to keep an unknown block type's BlockSet
// alive; it cannot import this module, which imports it.
setMissingDataBlockType(MissingDataBlock)

// A preserved block sits in the datalib like any other, so `library.<type>[id]`
// resolves to one; without a struct the data API throws `invalid path`.
registerDataAPI(MissingDataBlock)

// ----------------------------------------------------------------------------
// MissingToolMode — placeholder for a ToolMode subclass from an unloaded addon
// ----------------------------------------------------------------------------

/**
 * Stand-in for a ToolMode whose subclass isn't registered. Carries the
 * original struct name (set by nstructjs's abstract unpack hook) and any
 * fields the loader deposited as dynamic properties. Filtered out of the
 * runtime toolmode_map in scene.ts but kept in scene.toolmodes so re-save
 * round-trips it.
 */
export class MissingToolMode extends ToolMode {
  _origClsname: string = ''

  static toolModeDefine() {
    return {
      name       : 'MissingToolMode',
      uiname     : 'Missing (Addon Disabled)',
      icon       : -1,
      flag       : 0,
      description: 'Placeholder for a tool mode whose addon is not loaded.',
    }
  }

  static STRUCT = nstructjs.inlineRegister(
    this,
    `
MissingToolMode {
  _origClsname : string;
}
  `
  )
}

// MissingToolMode is intentionally NOT registered with ToolMode.register() —
// it must not appear in the toolmode enum or be selectable; it's only ever
// instantiated by the onUnknownClass hook for round-tripping serialized data.

// ----------------------------------------------------------------------------
// MissingToolOp — placeholder for a ToolOp that this build does not have
// ----------------------------------------------------------------------------

/**
 * Stand-in for a tool in a saved tool stack whose class isn't registered, because
 * its addon isn't loaded or the tool was removed. Keeps the tool's inputs and
 * outputs so a re-save writes them back under the original class name. Refuses
 * undo, redo and rerun, since it cannot do what the original tool did.
 */
export class MissingToolOp extends ToolOp {
  _origClsname: string = ''

  static tooldef() {
    return {
      uiname     : 'Missing Tool',
      toolpath   : 'app.__missing_tool',
      description: 'Placeholder for a saved tool that this version of the app does not have.',
      // private, so LastToolPanel does not offer the inputs for editing
      flag       : ToolFlags.PRIVATE,
      inputs     : {},
      outputs    : {},
    }
  }

  static STRUCT = nstructjs.inlineRegister(
    this,
    `
app.MissingToolOp {
  _origClsname : string;
}
  `
  )

  // can only come from a saved tool stack
  static canRun() {
    return false
  }

  override historyPreflight(): Refusal {
    return {reason: `This version of the app does not have the tool ${this._origClsname}`}
  }

  override genToolString(): string {
    return `Missing tool: ${this._origClsname}`
  }

  override calcUndoMem(): number {
    return 0
  }
}

// ----------------------------------------------------------------------------
// An opaque custom-data placeholder is supplied by whichever addon defines an
// attribute base class, through `registerOpaqueCustomDataElem` (above), so the
// hook below can hand it back from `onUnknownClass`.
// ----------------------------------------------------------------------------
// nstructjs hooks
// ----------------------------------------------------------------------------

/** nstructjs's mark for a class it made to stand in for one that is not registered. */
const PARSE_STRUCTS_DUMMY = Symbol.for('nstructjs.parseStructsDummy')

// nstructjs schema (NStruct) and manager shapes — the public typings don't
// expose these internals; cast to permissive local shapes.
interface SchemaField {
  name: string
  get?: string
}
interface FileSchema {
  name: string
  id: number
  fields: SchemaField[]
}
interface NStructManager {
  idgen: number
  stableIds?: boolean
  assignStructId?: (stt: FileSchema) => number
  structs: Record<string, FileSchema>
  struct_cls: Record<string, unknown>
  struct_ids: Record<number, FileSchema>
  null_natives?: Record<string, number>
  onUnknownClass?: (clsname: string, schema: FileSchema) => unknown
  onSerializeUnknown?: (obj: unknown) => string | undefined
}

function getManager(): NStructManager {
  return nstructjs.manager as unknown as NStructManager
}

/**
 * Register an unknown class's *file* schema into the global nstructjs manager so
 * the save path's `get_struct(_origClsname)` and `write_scripts()` can find it.
 * Mirrors what `parse_structs` does for an unknown struct: assigns
 * the id and stores the schema + a dummy class. Fixes the save-side blocker for
 * every placeholder kind (graph node/socket, toolmode, customdata).
 *
 * Leaves the class of an addon alone. An earlier stand-in is replaced if
 * `replace` is set, because it can have the schema of another file.
 */
function registerMissingStructGlobally(clsname: string, fileSchema: FileSchema, replace = false): void {
  const manager = getManager()
  if (clsname in manager.structs) {
    const isStandIn = (manager.struct_cls[clsname] as Record<symbol, boolean>)[PARSE_STRUCTS_DUMMY]
    if (!replace || !isStandIn) {
      return
    }
    delete manager.struct_ids[manager.structs[clsname].id]
  }

  // The file's own id belongs to the per-file istruct's id space, so it is
  // reassigned here — by name under the stable-id scheme, which is what makes
  // the id we write match the one the addon itself would have used.
  fileSchema.name = clsname
  if (manager.assignStructId) {
    manager.assignStructId(fileSchema)
  } else {
    fileSchema.id = manager.idgen++
  }

  const dummy = function (this: unknown) {} as unknown as {
    structName: string
    newSTRUCT: () => unknown
    prototype: Record<string, unknown>
  }
  dummy.structName = clsname
  dummy.prototype.structName = clsname
  dummy.prototype.loadSTRUCT = function (this: unknown, reader: (obj: unknown) => void) {
    reader(this)
  }
  dummy.newSTRUCT = function (this: new () => unknown) {
    return new this()
  }
  // so that the next file with this class reaches onUnknownClass as well
  ;(dummy as unknown as Record<symbol, boolean>)[PARSE_STRUCTS_DUMMY] = true

  manager.structs[clsname] = fileSchema
  manager.struct_cls[clsname] = dummy
  manager.struct_ids[fileSchema.id] = fileSchema
}

/** A struct that stands in for one of an addon that is not loaded. */
export interface StandInStruct {
  schema: FileSchema
  cls: unknown
}

/**
 * Takes every stand-in out of the global manager and returns them. A stand-in holds the
 * name of the addon's own class, so the addon cannot register it while the stand-in is there.
 */
export function takeStandInStructs(): StandInStruct[] {
  const manager = getManager()
  const taken: StandInStruct[] = []

  for (const [name, cls] of Object.entries(manager.struct_cls)) {
    if (!(cls as Record<symbol, boolean>)[PARSE_STRUCTS_DUMMY]) {
      continue
    }

    const schema = manager.structs[name]
    taken.push({schema, cls})
    delete manager.structs[name]
    delete manager.struct_cls[name]
    delete manager.struct_ids[schema.id]
  }

  return taken
}

/** Puts back each stand-in whose name is still free. */
export function putBackStandInStructs(standIns: StandInStruct[]): void {
  const manager = getManager()

  for (const {schema, cls} of standIns) {
    if (!(schema.name in manager.structs)) {
      manager.structs[schema.name] = schema
      manager.struct_cls[schema.name] = cls
      manager.struct_ids[schema.id] = schema
    }
  }
}

/**
 * Preserve the *file's* schema for every struct this build does not know, so the
 * next `write_scripts()` re-emits them and a later load (with the owning addon
 * back) can still read the bytes `MissingDataBlock` kept. Without this the
 * placeholder's payload survives a save while the addon is off, but the schema
 * needed to interpret it does not, and the next load dies on
 * `this.structs[cls.structName]`.
 *
 * It cannot be narrowed to the one class that was parked: a DATABLOCK record
 * names the block's `blockDefine().typeName` ("leafmesh"), never its struct name
 * ("leafmesh.LeafMeshData"), and with the addon absent nothing maps one to the
 * other. Everything the file declares and this build lacks is, by construction,
 * from something not loaded — which is exactly what has to survive.
 *
 * The `onUnknownClass` hook does the same for the placeholder kinds it handles;
 * the DataBlock path never reaches that hook, because appstate resolves block
 * classes itself.
 */
export function preserveMissingBlockSchemas(istruct: unknown): void {
  const structs = (istruct as {structs?: Record<string, FileSchema>} | undefined)?.structs
  if (!structs) {
    return
  }

  const manager = getManager()
  for (const name in structs) {
    if (!(name in manager.structs)) {
      registerMissingStructGlobally(name, structs[name])
    }
  }
}

/**
 * Re-attach the base graph save-getters that `write_scripts(include_code=false)`
 * stripped from the embedded file schema. Without them the writer packs live
 * objects where ints/arrays are expected (see plan "Why getter re-injection is
 * needed"). Getter strings are copied by field name from the live schema of the
 * base class `baseName`, which retains them.
 */
function reinjectGetters(fileSchema: FileSchema, baseName: string, fieldNames: string[]): void {
  const base = getManager().structs[baseName]
  if (!base) {
    return
  }

  for (const name of fieldNames) {
    const baseField = base.fields.find((f) => f.name === name)
    const field = fileSchema.fields.find((f) => f.name === name)
    if (baseField?.get !== undefined && field !== undefined) {
      field.get = baseField.get
    }
  }
}

/**
 * Installs the onUnknownClass + onSerializeUnknown hooks on nstructjs's
 * global manager so that unknown Node / NodeSocketType / ToolOp / ToolMode /
 * CustomDataElem subclasses are preserved instead of crashing the load. Must be
 * called once at app start, before any file is loaded.
 *
 * The placeholder kind is chosen by sniffing the file schema's field names (the
 * dotted namespace prefix is unreliable across the many subclasses; nstructjs's
 * `inlineRegister` flattens base fields into every subclass schema, so base
 * field names are always present). Every branch also registers the schema into
 * the global manager so the next save can round-trip it.
 */
export function installMissingAddonHooks(): void {
  const manager = getManager()

  manager.onUnknownClass = (clsname: string, fileSchema: FileSchema) => {
    // the placeholder gets the fields of this file, so it is saved with them
    registerMissingStructGlobally(clsname, fileSchema, true)

    const names = new Set((fileSchema?.fields ?? []).map((f) => f.name))

    // Graph socket: socketName + edges + socketType.
    if (names.has('socketName') && names.has('edges') && names.has('socketType')) {
      reinjectGetters(fileSchema, 'graph.NodeSocketType', ['node', 'edges'])
      return MissingNodeSocket
    }

    // Graph node: inputs + outputs + graph_ui_pos.
    if (names.has('inputs') && names.has('outputs') && names.has('graph_ui_pos')) {
      reinjectGetters(fileSchema, 'graph.Node', ['inputs', 'outputs'])
      return MissingNode
    }

    // ToolOp: inputs + outputs, without the graph_ui_pos of a graph node.
    if (names.has('inputs') && names.has('outputs')) {
      reinjectGetters(fileSchema, 'toolsys.ToolOp', ['inputs', 'outputs'])
      return MissingToolOp
    }

    // Mesh CustomDataElem subclass (mesh.* + CustomData), if the placeholder
    // has been published by the mesh addon.
    if (clsname.startsWith('mesh.') && clsname.includes('CustomData') && opaqueCustomDataElemCls) {
      return opaqueCustomDataElemCls
    }

    // Fallback: treat as a ToolMode placeholder.
    return MissingToolMode
  }

  manager.onSerializeUnknown = (obj: unknown) => {
    const placeholder = obj as {_origClsname?: string} | null
    return placeholder?._origClsname || undefined
  }
}

/**
 * Wire a per-file `STRUCT` instance so unknown classes route to the placeholder
 * hooks. Copies the global manager's onUnknownClass / onSerializeUnknown onto the
 * per-file `istruct` — the read path resolves the hook off the manager instance
 * that owns the read (plan blocker A). Call after `parse_structs` and after
 * `installMissingAddonHooks()` has populated the global hooks.
 *
 * The `parse_structs` dummy classes no longer need scrubbing here: vendor
 * nstructjs flags them (`isParseStructsDummy`) and the read path now treats a
 * flagged dummy as unknown whenever an `onUnknownClass` hook is installed, so the
 * placeholder / `_origClsname` machinery engages for genuinely-unknown classes
 * while real registered classes are untouched.
 */
export function applyMissingAddonHooks(struct: unknown): void {
  const src = getManager()
  const dst = struct as unknown as NStructManager
  dst.onUnknownClass = src.onUnknownClass
  dst.onSerializeUnknown = src.onSerializeUnknown
}

/**
 * Struct layouts of preserved data blocks.
 *
 * A file lists one layout for each struct name. A `MissingDataBlock` keeps the bytes of
 * the file it came from, and the app can have the same struct with another layout, for
 * example from another version of the addon. A file with such a block has a record in front
 * of it with the layouts that differ. An older build skips the record.
 */

import {nstructjs} from '../path.ux/scripts/pathux.js'

type StructManager = InstanceType<typeof nstructjs.STRUCT>

/** The text of each struct by its name. */
export type StructLayouts = ReadonlyMap<string, string>

const layoutsOfFile = new WeakMap<StructManager, StructLayouts>()

function readLayouts({structs}: StructManager): StructLayouts {
  const names = Object.keys(structs)
  return new Map(names.map((name) => [name, nstructjs.STRUCT.formatStruct(structs[name], false, true)]))
}

/** The layouts that a file was written with. `istruct` is the manager made for that file. */
export function getFileLayouts(istruct: StructManager): StructLayouts {
  let layouts = layoutsOfFile.get(istruct)
  if (!layouts) {
    layouts = readLayouts(istruct)
    layoutsOfFile.set(istruct, layouts)
  }
  return layouts
}

/** Writes the records of one file. */
export class BlockSchemaWriter {
  private current?: StructLayouts
  private last = ''

  /**
   * What the record in front of a block has to contain, or undefined if the block needs
   * none. An empty record repeats the one before it.
   */
  next(layouts: StructLayouts): string | undefined {
    const current = (this.current ??= readLayouts(nstructjs.manager))
    const differing = [...layouts].filter(([name, text]) => current.get(name) !== text)
    if (differing.length === 0) {
      return undefined
    }

    const record = differing.map(([, text]) => text + '\n').join('')
    if (record === this.last) {
      return ''
    }
    this.last = record
    return record
  }
}

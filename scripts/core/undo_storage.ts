/**
 * Undo data that an addon keeps outside its tools, such as an engine's own log.
 * The tool stack only drops its tools when a file is opened, so an addon that has
 * such data registers a function here that clears it.
 */

export type ClearUndoStorage = () => void

const storages = new Map<ClearUndoStorage, string>()

/** `label` names the storage in the console when clearing it fails. */
export function registerUndoStorage(clear: ClearUndoStorage, label: string): void {
  storages.set(clear, label)
}

export function unregisterUndoStorage(clear: ClearUndoStorage): void {
  storages.delete(clear)
}

/** Clears every registered storage. Valid only once no tool can be undone or redone. */
export function clearUndoStorage(): void {
  for (const [clear, label] of storages) {
    try {
      clear()
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error(`clearing the undo storage "${label}" failed:`, error)
    }
  }
}

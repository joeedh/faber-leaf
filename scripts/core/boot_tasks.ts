/**
 * Async work an addon needs finished before the app builds its UI or reads a
 * file — the seam that replaced core's hardcoded `await sculptcore.getWasm()`
 * in `entry_point.js` (P16 W3b step 4).
 *
 * `AddonManager.start()` awaits every registered task after the enable pass, so
 * a task may be registered from `register(api)` and is guaranteed to have run
 * before `startAddons()` resolves. A task that rejects is reported and skipped:
 * one addon failing to warm up must not take the whole boot down.
 */

export type BootTask = () => Promise<void>

interface BootTaskEntry {
  label: string
  isDone?: () => boolean
  settled: boolean
}

const tasks = new Map<BootTask, BootTaskEntry>()

/**
 * `label` names the task in the console when it fails. `isDone` says that there is
 * nothing to wait for, as when an addon is turned on again and its engine is loaded.
 */
export function registerBootTask(fn: BootTask, label: string, isDone?: () => boolean): void {
  tasks.set(fn, {label, isDone, settled: false})
}

export function unregisterBootTask(fn: BootTask): void {
  tasks.delete(fn)
}

export function listBootTasks(): readonly string[] {
  return [...tasks.values()].map((entry) => entry.label)
}

function isPending(entry: BootTaskEntry): boolean {
  return !entry.settled && !entry.isDone?.()
}

/** Whether a registered task has not run yet and has something to wait for. */
export function hasPendingBootTasks(): boolean {
  return [...tasks.values()].some(isPending)
}

/**
 * Runs every pending task concurrently and resolves once all have settled.
 * Tasks registered while this is running are not picked up — call it again.
 */
export async function runBootTasks(): Promise<void> {
  const pending = [...tasks].filter(([, entry]) => isPending(entry))
  const runs = pending.map(async ([fn, entry]) => {
    try {
      await fn()
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(`boot task "${entry.label}" failed:`, err)
    } finally {
      entry.settled = true
    }
  })
  await Promise.all(runs)
}

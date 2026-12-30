/* eslint-disable no-console */
/**
 * Temporary folders of the NW.js integration suites.
 *
 * Every jest run gets one folder in the system's temp folder, and TEMP points to
 * it while the run lasts. So everything the suites, their workers and the NW.js
 * processes put in `os.tmpdir()` goes away with that one folder at the end.
 *
 * Cleaning up never fails a run: what can't be deleted is left for a later run,
 * which removes leftovers older than a day.
 */
import fs from 'node:fs'
import os from 'node:os'
import Path from 'node:path'
import {setTimeout as sleep} from 'node:timers/promises'

/** Prefix of the runs' folders and of the profiles, and the only one ever swept. */
export const TEMP_PREFIX = 'nwprof-'

const DAY = 24 * 60 * 60 * 1000
const TEMP_VARS = ['TEMP', 'TMP', 'TMPDIR']

/** Deletes a folder. Returns false, and doesn't throw, if something in it is locked. */
export function tryRemove(dir) {
  try {
    fs.rmSync(dir, {recursive: true, force: true})
    return true
  } catch {
    return false
  }
}

/** Like `tryRemove`, but waits up to `maxMs` for processes to let go of the files. */
export async function removeWithRetries(dir, maxMs = 10000) {
  const end = Date.now() + maxMs
  while (!tryRemove(dir)) {
    if (Date.now() >= end) {
      return false
    }
    await sleep(250)
  }
  return true
}

/**
 * Deletes folders that killed runs left in `root`, oldest first, and returns how
 * many. Starts no further deletion after `maxCount` folders or `maxMs`, because
 * thousands of profiles would take many minutes.
 */
export function removeStale(root, {maxCount = 20, maxMs = 5000, minAge = DAY} = {}) {
  const start = Date.now()
  const stale = []
  try {
    for (const entry of fs.readdirSync(root, {withFileTypes: true})) {
      // A link or a junction is not a directory here.
      if (!entry.name.startsWith(TEMP_PREFIX) || !entry.isDirectory()) {
        continue
      }
      const path = Path.join(root, entry.name)
      const stat = fs.lstatSync(path, {throwIfNoEntry: false})
      if (stat?.isDirectory() && start - stat.mtimeMs > minAge) {
        stale.push({path, time: stat.mtimeMs})
      }
    }
  } catch {
    return 0
  }
  stale.sort((a, b) => a.time - b.time)

  let removed = 0
  for (const [i, {path}] of stale.slice(0, maxCount).entries()) {
    if (Date.now() - start > maxMs) {
      break
    }
    // Windows refuses to rename a folder with open files, so one in use stays whole.
    const renamed = Path.join(root, `${TEMP_PREFIX}old-${process.pid}-${start}-${i}`)
    try {
      fs.renameSync(path, renamed)
    } catch {
      continue
    }
    if (tryRemove(renamed)) {
      removed++
    }
  }
  return removed
}

/** The current run's folder, and the environment to put back after it. */
let run

/** Jest's globalSetup: workers and NW.js inherit the environment set here. */
export function startRun(root = os.tmpdir()) {
  removeStale(root)
  const dir = fs.mkdtempSync(Path.join(root, `${TEMP_PREFIX}run-`))
  run = {dir, env: TEMP_VARS.map((name) => [name, process.env[name]])}
  for (const name of TEMP_VARS) {
    process.env[name] = dir
  }
}

/** Jest's globalTeardown. SC_TEST_KEEP_TEMP=1 keeps the folder, to look at dumps. */
export async function finishRun() {
  if (!run) {
    return
  }
  const {dir, env} = run
  run = undefined
  for (const [name, value] of env) {
    if (value === undefined) {
      delete process.env[name]
    } else {
      process.env[name] = value
    }
  }
  if (process.env.SC_TEST_KEEP_TEMP === '1') {
    console.log(`[integration] kept ${dir}`)
  } else if (!(await removeWithRetries(dir))) {
    console.warn(`[integration] could not delete all of ${dir}; a run after a day will try again`)
  }
}

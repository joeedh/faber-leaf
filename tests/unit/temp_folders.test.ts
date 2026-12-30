/**
 * @jest-environment node
 *
 * The cleanup of the integration suites' temporary folders, without NW.js.
 */
import fs from 'node:fs'
import os from 'node:os'
import Path from 'node:path'

import {jest} from '@jest/globals'

import {finishRun, removeStale, removeWithRetries, startRun, TEMP_PREFIX} from '../integration/temp_folders.mjs'

let root: string

beforeEach(() => {
  root = fs.mkdtempSync(Path.join(os.tmpdir(), 'tempfolders-'))
})

afterEach(() => {
  fs.rmSync(root, {recursive: true, force: true})
})

/** Makes a folder with a file in it, last changed `days` ago. */
function makeFolder(name: string, days: number) {
  const dir = Path.join(root, name)
  fs.mkdirSync(dir)
  fs.writeFileSync(Path.join(dir, 'file'), 'x')
  const time = Date.now() / 1000 - days * 24 * 60 * 60
  fs.utimesSync(dir, time, time)
  return dir
}

describe('removeStale', () => {
  test('removes only old folders with the prefix', () => {
    makeFolder(`${TEMP_PREFIX}old`, 2)
    makeFolder(`${TEMP_PREFIX}new`, 0.5)
    makeFolder('other-old', 2)
    const file = Path.join(root, `${TEMP_PREFIX}file`)
    fs.writeFileSync(file, 'x')
    fs.utimesSync(file, 1, 1)

    expect(removeStale(root)).toBe(1)
    expect(fs.readdirSync(root).sort()).toEqual([`${TEMP_PREFIX}file`, `${TEMP_PREFIX}new`, 'other-old'])
  })

  test('leaves links and what they point to', () => {
    const target = makeFolder('target', 2)
    const link = Path.join(root, `${TEMP_PREFIX}link`)
    fs.symlinkSync(target, link, 'junction')

    expect(removeStale(root, {minAge: -1000})).toBe(0)
    expect(fs.existsSync(Path.join(link, 'file'))).toBe(true)
  })

  test('stops at the limit, oldest first', () => {
    for (const days of [2, 5, 3, 4]) {
      makeFolder(`${TEMP_PREFIX}${days}`, days)
    }
    expect(removeStale(root, {maxCount: 2})).toBe(2)
    expect(fs.readdirSync(root).sort()).toEqual([`${TEMP_PREFIX}2`, `${TEMP_PREFIX}3`])
    expect(removeStale(root, {maxMs: -1})).toBe(0)
  })

  test('a missing temp folder is no error', () => {
    expect(removeStale(Path.join(root, 'missing'))).toBe(0)
  })

  // Only Windows locks open files.
  const onWindows = process.platform === 'win32' ? test : test.skip
  onWindows('leaves a folder in use whole', () => {
    const dir = makeFolder(`${TEMP_PREFIX}busy`, 2)
    fs.writeFileSync(Path.join(dir, 'another'), 'x')
    const time = Date.now() / 1000 - 2 * 24 * 60 * 60
    fs.utimesSync(dir, time, time)
    const handle = fs.openSync(Path.join(dir, 'file'), 'r')
    try {
      expect(removeStale(root)).toBe(0)
      expect(fs.readdirSync(dir).sort()).toEqual(['another', 'file'])
    } finally {
      fs.closeSync(handle)
    }
    expect(removeStale(root)).toBe(1)
  })
})

describe('a locked folder', () => {
  const locked = () => {
    throw new Error('EBUSY')
  }

  afterEach(() => {
    jest.restoreAllMocks()
  })

  test('is tried again', async () => {
    const dir = makeFolder('locked', 0)
    jest.spyOn(fs, 'rmSync').mockImplementationOnce(locked)
    expect(await removeWithRetries(dir)).toBe(true)
    expect(fs.existsSync(dir)).toBe(false)
  })

  test('is given up without an error', async () => {
    jest.spyOn(fs, 'rmSync').mockImplementation(locked)
    expect(await removeWithRetries(makeFolder('locked', 0), 0)).toBe(false)
  })
})

test('a run has a temp folder of its own, which goes away with it', async () => {
  const before = process.env.TEMP
  startRun(root)
  const dir = process.env.TEMP ?? ''
  expect(Path.dirname(dir)).toBe(root)
  expect(Path.basename(dir)).toMatch(/^nwprof-run-/)
  fs.mkdtempSync(Path.join(dir, 'suite-'))

  await finishRun()
  expect(fs.readdirSync(root)).toEqual([])
  expect(process.env.TEMP).toBe(before)
})

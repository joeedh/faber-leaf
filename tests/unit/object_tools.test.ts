/**
 * The `ObjectTools` wrappers in scripts/sceneobject/sceneobject_ops.js: which op
 * each one runs, and with what inputs.
 *
 * path.ux and the scene object classes don't load in the unit harness, so they
 * are replaced here and the ops only record what they are given. The harness loads
 * a `.js` file as CommonJS, hence `jest.mock` and not `unstable_mockModule`.
 */
import {beforeEach, describe, expect, jest, test} from '@jest/globals'
import * as selectTypes from '../../scripts/core/select_types.js'

const SELECT = 1

class Input {
  value: unknown
  setValue(value: unknown) {
    this.value = value
  }
}

class RecordedSelectOp {
  inputs = {mode: new Input(), objectId: new Input(), setActive: new Input()}
}

class ToolOp {
  static register() {}
}

jest.mock('../../scripts/path.ux/scripts/pathux.js', () => ({ToolOp, FlagProperty: class {}}))
jest.mock('../../scripts/core/select_types.js', () => selectTypes)
jest.mock('../../scripts/util/vectormath.js', () => ({Vector3: class {}, Matrix4: class {}}))
jest.mock('../../scripts/sceneobject/selectops.js', () => ({ObjectSelectOneOp: RecordedSelectOp}))
jest.mock('../../scripts/sceneobject/sceneobject.js', () => ({
  composeObjectMatrix: () => undefined,
  ObjectFlags        : {SELECT},
  SceneObject        : class {},
}))
jest.mock('../../scripts/sceneobject/sceneobject_base.js', () => ({ObjectDataTypes: []}))

const {SelOneToolModes} = selectTypes
const {ObjectTools} = jest.requireActual<typeof import('../../scripts/sceneobject/sceneobject_ops.js')>(
  '../../scripts/sceneobject/sceneobject_ops.js'
)

let ran: unknown[] = []
beforeEach(() => {
  ran = []
})

/** A context whose highlighted object has the given flag. */
function contextWith(highlight: {lib_id: number; flag: number} | undefined) {
  const run = (_ctx: unknown, tool: unknown) => ran.push(tool)
  return {
    scene    : {objects: {highlight}},
    api      : {execTool: run},
    toolstack: {execTool: run},
  }
}

function selectInputs(flag: number, unique: boolean) {
  ObjectTools.SelectOne(contextWith({lib_id: 7, flag}), unique)
  expect(ran).toHaveLength(1)
  const {mode, objectId, setActive} = (ran[0] as RecordedSelectOp).inputs
  return {mode: mode.value, objectId: objectId.value, setActive: setActive.value}
}

describe('ObjectTools.SelectOne', () => {
  test('selects only the highlighted object by default', () => {
    expect(selectInputs(0, true)).toEqual({mode: SelOneToolModes.UNIQUE, objectId: 7, setActive: true})
  })

  test('adds an unselected object and makes it active', () => {
    expect(selectInputs(0, false)).toEqual({mode: SelOneToolModes.ADD, objectId: 7, setActive: true})
  })

  test('removes a selected object', () => {
    expect(selectInputs(SELECT, false)).toEqual({mode: SelOneToolModes.SUB, objectId: 7, setActive: false})
  })

  test('does nothing with no object under the mouse', () => {
    ObjectTools.SelectOne(contextWith(undefined), false)
    expect(ran).toEqual([])
  })
})

test('ObjectTools.Delete deletes the selected objects', () => {
  ObjectTools.Delete(contextWith(undefined))
  expect(ran).toEqual(['object.delete_selected()'])
})

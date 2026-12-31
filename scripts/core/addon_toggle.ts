/**
 * Turns an addon on or off, installs it or uninstalls it while a project is open.
 *
 * The project is saved in memory, the addon is changed, and the copy is loaded.
 * Loading reads each object as its own class or as a placeholder, depending on
 * what is registered at that moment, so the same steps work in both directions.
 */

import {ScreenArea} from '../path.ux/scripts/pathux.js'
import {areaclasses} from '../path.ux/scripts/screen/area_base'
import addonManager, {type AddonOpResult} from '../addon/addon.js'
import {listAppInstances, peekAppState, withAppInstance} from './app_instance'
import {hasPendingBootTasks, runBootTasks} from './boot_tasks'
import {BlockTypes, Library, type DataBlock} from './lib_api'
import {MissingDataBlock, putBackStandInStructs, takeStandInStructs, type StandInStruct} from './missing_addon'
import {RootLoadFileOp} from './root_load_file_op'
import {clearUndoStorage} from './undo_storage'

/** One app instance's project, kept while an addon is changed. */
interface OpenProject {
  state: AppStateGlobal
  copy: ArrayBuffer
  /** Kept here because a load that fails replaces the `datalib` that holds them. */
  screens: DataBlock[]
  activeScreen?: DataBlock
  /** Ids of the blocks from an old file. The copy has the current version, so reading it does not mark them. */
  legacyBlocks: ReadonlySet<number>
}

const BLOCKED_EVENTS = [
  'pointerdown',
  'pointermove',
  'pointerup',
  'mousedown',
  'mousemove',
  'mouseup',
  'click',
  'dblclick',
  'contextmenu',
  'wheel',
  'touchstart',
  'touchmove',
  'touchend',
  'keydown',
  'keyup',
  'beforeinput',
  'input',
  'dragstart',
  'drop',
]

let changing = false

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function findLegacyBlocks({datalib}: AppStateGlobal): MissingDataBlock[] {
  const blocks: DataBlock[] = [...datalib.allBlocks]
  return blocks.filter((block) => block instanceof MissingDataBlock).filter((block) => block._legacyStructIds)
}

function saveProject(state: AppStateGlobal): OpenProject {
  const {screen} = state.datalib.libmap
  return {
    state,
    copy        : withAppInstance(state, () => state.createUndoFile()),
    screens     : [...screen],
    activeScreen: screen.active,
    legacyBlocks: new Set(findLegacyBlocks(state).map((block) => block.lib_id)),
  }
}

function loadProject({state, copy, legacyBlocks}: OpenProject): void {
  withAppInstance(state, () => state.loadUndoFile(copy))

  for (const id of legacyBlocks) {
    const block = state.datalib.get(id)
    if (block instanceof MissingDataBlock) {
      block._legacyStructIds = true
    }
  }
}

/** Gives the instance a new `datalib` with its screens, after a load that failed. */
function restoreScreens({state, screens, activeScreen}: OpenProject): void {
  withAppInstance(state, () => {
    state.datalib = new Library()
    for (const block of screens) {
      block.lib_id = block.graph_id = -1
      state.datalib.add(block)
    }
    state.datalib.libmap.screen.active = activeScreen
  })
}

/** Whether loading the project again would replace a placeholder or add a missing block type. */
function hasPlaceholders({datalib}: AppStateGlobal): boolean {
  for (const cls of BlockTypes) {
    if (!(cls.blockDefine().typeName in datalib.libmap)) {
      return true
    }
  }

  for (const lib of datalib.libs) {
    if (lib._origTypeName !== undefined || lib.some((block) => block instanceof MissingDataBlock)) {
      return true
    }
  }

  // a tool mode of an addon that is off has no place in the scene's map
  return datalib.scene.some((scene) => {
    const usable = new Set(Object.values(scene.toolmode_map))
    return scene.toolmodes.some((mode) => !usable.has(mode))
  })
}

/** Removes the editors of `classes` from an area, which shows another editor if it showed one of them. */
function closeAreaEditors(sarea: ScreenArea, classes: ReadonlySet<unknown>): void {
  const closing = sarea.editors.filter((editor) => classes.has(editor.constructor))
  if (closing.length === 0) {
    return
  }

  if (sarea.area && closing.includes(sarea.area)) {
    const other = sarea.editors.find((editor) => !closing.includes(editor))
    sarea.switchEditor(other ? (other.constructor as (typeof areaclasses)[string]) : areaclasses.view3d)
  }

  for (const editor of closing) {
    editor.owning_sarea = undefined
    editor.dead = true
    editor.remove()

    sarea.editors.splice(sarea.editors.indexOf(editor), 1)
    for (const name of Object.keys(sarea.editormap)) {
      if (sarea.editormap[name] === editor) {
        delete sarea.editormap[name]
      }
    }
  }

  sarea.switcher?.flagUpdate()
}

/** Removes the addon's editors from every screen, because a screen with one could not be saved. */
function closeEditors({state, screens}: OpenProject, id: string): void {
  const classes = new Set<unknown>(addonManager.getAddonAPI(id)?.classes.editorClasses)

  withAppInstance(state, () => {
    for (const block of screens) {
      const {screen} = block as DataBlock & {screen: AppStateGlobal['screen']}
      // a screen that was never shown has none
      screen.ctx ??= state.ctx
      for (const sarea of screen.sareas) {
        closeAreaEditors(sarea as unknown as ScreenArea, classes)
      }
    }
  })
}

function enabledAddons(): Set<string> {
  const ids = [...addonManager.idmap.keys()]
  return new Set(ids.filter((id) => addonManager.isEnabled(id)))
}

/** Turns addons on and off until `wanted` are the enabled ones. Returns the stand-ins it took out. */
function restoreAddons(wanted: ReadonlySet<string>): StandInStruct[] {
  // dependents come after what they depend on
  for (const id of [...addonManager.addons].reverse().map((rec) => rec.manifest?.id)) {
    if (id !== undefined && addonManager.isEnabled(id) && !wanted.has(id)) {
      addonManager.disable(id)
    }
  }

  const missing = [...wanted].filter((id) => !addonManager.isEnabled(id))
  if (missing.length === 0) {
    return []
  }

  const standIns = takeStandInStructs()
  for (const id of missing) {
    addonManager.enable(id)
  }
  return standIns
}

/** Empties the undo history, which starts again from the project as it is now. */
function restartHistory({state, copy}: OpenProject): void {
  state.toolstack.dropSteps(state.ctx)
  state.toolstack.prepend(new RootLoadFileOp(copy))
  state.toolstack.cur = 0
}

/** Blocks input and saving. Returns what allows them again. */
function lockProjects(states: readonly AppStateGlobal[]): () => void {
  const block = (event: Event) => {
    event.stopImmediatePropagation()
    if (event.cancelable) {
      event.preventDefault()
    }
  }

  for (const type of BLOCKED_EVENTS) {
    window.addEventListener(type, block, {capture: true, passive: false})
  }
  for (const state of states) {
    state.documentLocked = true
  }

  return () => {
    for (const type of BLOCKED_EVENTS) {
      window.removeEventListener(type, block, {capture: true})
    }
    for (const state of states) {
      state.documentLocked = false
    }
  }
}

/** Loads the copies. If one cannot be loaded, changes the addons back and loads them all again. */
function loadProjects(
  projects: readonly OpenProject[],
  before: ReadonlySet<string>,
  standIns: StandInStruct[],
  result: AddonOpResult
): AddonOpResult {
  try {
    projects.forEach(loadProject)
    return result
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Could not load the project after changing an addon', error)
    standIns.push(...restoreAddons(before))

    const message = `The project could not be loaded after the change, so it was reverted: ${errorText(error)}`
    const failure: AddonOpResult = {ok: false, reason: 'load-failed', error, message}

    for (const project of projects) {
      restoreScreens(project)
      try {
        loadProject(project)
      } catch (error2) {
        // eslint-disable-next-line no-console
        console.error('Could not load the project again', error2)
        restoreScreens(project)
        failure.message = `The project could not be loaded again. Open it from its file: ${errorText(error2)}`
      }
    }
    return failure
  }
}

function openStates(): AppStateGlobal[] {
  return listAppInstances().filter((state) => state.screen !== undefined)
}

function saveProjects(states: readonly AppStateGlobal[], problem: string): OpenProject[] | AddonOpResult {
  try {
    return states.map(saveProject)
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Could not save the project before changing an addon', error)
    const message = `${problem}, because the project could not be saved: ${errorText(error)}`
    return {ok: false, reason: 'save-failed', error, message}
  }
}

/** Waits until no tool runs in any of the instances. */
async function waitForTools(states: readonly AppStateGlobal[]): Promise<void> {
  while (states.some(({toolstack}) => toolstack.locked || toolstack.lockQueueLength > 0)) {
    await Promise.all(states.map(({toolstack}) => toolstack.idle()))
  }
}

/** Runs `run` while the projects can be neither edited nor saved, and no other addon can be changed. */
async function whileLocked<T>(states: readonly AppStateGlobal[], run: () => Promise<T>): Promise<T> {
  changing = true
  const unlock = lockProjects(states)
  try {
    return await run()
  } finally {
    unlock()
    changing = false
  }
}

interface AddonChange {
  projects: OpenProject[]
  /** The addons that were on before the change. */
  before: ReadonlySet<string>
  standIns: StandInStruct[]
  enabled: boolean
  /** The instance whose undo history is kept. */
  keepHistory?: AppStateGlobal
}

/** Loads the projects after the addon manager has made the change, if that makes a difference to them. */
function finishChange(change: AddonChange, result: AddonOpResult): AddonOpResult {
  const {projects, before, standIns, enabled, keepHistory} = change
  try {
    if (enabled && standIns.length === 0 && !projects.some(({state}) => hasPlaceholders(state))) {
      return result
    }

    const loaded = loadProjects(projects, before, standIns, result)
    for (const project of projects) {
      if (project.state !== keepHistory) {
        restartHistory(project)
      }
    }
    return loaded
  } finally {
    putBackStandInStructs(standIns)
    window.redraw_viewport?.()
  }
}

export interface SetAddonOptions {
  /** False if the call is not from a tool that can be undone. The active instance's history is cleared then too. */
  undoable?: boolean
}

const BUSY: AddonOpResult = {ok: false, reason: 'busy', message: 'Another addon is still being changed'}

/**
 * Turns the addon on or off, and gives its data in every open project its own class or a
 * placeholder. Without an open project it only calls the addon manager. The undo history of
 * the active app instance is kept, so call this from a tool that can be undone, or pass
 * `undoable: false`. The history of other instances is cleared.
 *
 * Returns a promise only if the addon has to load something first, such as its engine.
 * Input and saving are blocked until then. `ok: false` does not say which state the addon
 * is in, for which there is `addonManager.isEnabled`.
 */
export function setAddonEnabled(
  id: string,
  enabled: boolean,
  {undoable = true}: SetAddonOptions = {}
): AddonOpResult | Promise<AddonOpResult> {
  const run = () => (enabled ? addonManager.enable(id) : addonManager.disable(id))
  const states = openStates()

  // the manager answers these without changing anything
  const refused = !addonManager.idmap.has(id) || (!enabled && addonManager.enabledDependents(id).length > 0)
  if (states.length === 0 || refused || addonManager.isEnabled(id) === enabled) {
    return run()
  }

  if (changing) {
    return BUSY
  }

  const name = addonManager.idmap.get(id)?.manifest?.name ?? id

  if (enabled && states.some((state) => findLegacyBlocks(state).length > 0)) {
    const message =
      `"${name}" cannot be turned on while this project is open, because the project comes from an older version of ` +
      'the app and has data of an addon that was off. Make a new project, turn the addon on, and then open the file.'
    return {ok: false, reason: 'legacy-data', message}
  }

  const projects = saveProjects(states, `"${name}" was not changed`)
  if (!Array.isArray(projects)) {
    return projects
  }

  const active = peekAppState()
  const change: AddonChange = {
    projects,
    before  : enabledAddons(),
    standIns: enabled ? takeStandInStructs() : [],
    enabled,
    keepHistory: undoable ? active : undefined,
  }

  if (!enabled) {
    for (const project of projects) {
      closeEditors(project, id)
    }
  }

  const result = run()
  if (!hasPendingBootTasks()) {
    return finishChange(change, result)
  }

  active?.ctx.message(`Loading ${name}…`)
  return whileLocked(states, async () => {
    await runBootTasks()
    return finishChange(change, result)
  })
}

/** Imports the addons that were installed since the last call, turns them on and loads what they need. */
async function importAndEnable(change: AddonChange): Promise<AddonOpResult> {
  const {loaded, failed} = await addonManager.importInstalledAddons()
  const results = loaded.map((id) => addonManager.enable(id))
  if (hasPendingBootTasks()) {
    await runBootTasks()
  }

  const messages = failed.map(({message}) => message)
  messages.push(...results.flatMap(({ok, message}) => (ok || !message ? [] : [message])))
  const result: AddonOpResult = messages.length === 0 ? {ok: true} : {ok: false, message: messages.join('\n')}

  if (loaded.length === 0) {
    putBackStandInStructs(change.standIns)
    return result
  }
  return finishChange(change, result)
}

/**
 * Loads the addons that were installed since the last call and turns them on. Their data in
 * the open projects gets its own class. Input and saving are blocked until then.
 */
export async function loadInstalledAddons(): Promise<AddonOpResult> {
  const states = openStates()
  await waitForTools(states)
  if (changing) {
    return BUSY
  }

  if (states.some((state) => findLegacyBlocks(state).length > 0)) {
    const message =
      'The addon was installed, but it cannot be loaded while this project is open, because the project comes from ' +
      'an older version of the app and has data of an addon that was off. It is loaded when the app starts again.'
    return {ok: false, reason: 'legacy-data', message}
  }

  // before the import, which can replace the schema that the placeholders were read with
  const projects = saveProjects(states, 'The addon was installed, but it is not loaded until the app starts again')
  if (!Array.isArray(projects)) {
    return projects
  }

  const result = await whileLocked(states, async () => {
    // importing a module registers its structs, which skips a name that a stand-in has
    const standIns = takeStandInStructs()
    const change: AddonChange = {
      projects,
      before: enabledAddons(),
      standIns,
      enabled    : true,
      keepHistory: peekAppState(),
    }
    try {
      return await importAndEnable(change)
    } finally {
      putBackStandInStructs(standIns)
    }
  })

  // an addon that was off when it was uninstalled still has that flag
  const settings = peekAppState()?.settings
  if (settings) {
    settings.syncAddonList()
    settings.syncEnabledFlags()
    settings.save()
  }
  return result
}

/**
 * Turns an installed addon off and removes it. Its data in the open projects becomes
 * placeholders. This cannot be undone, so it clears the undo history of every app instance.
 */
export async function uninstallAddon(id: string): Promise<AddonOpResult> {
  const rec = addonManager.idmap.get(id)
  if (rec?.builtin) {
    return {ok: false, reason: 'builtin', message: `"${rec.name}" is part of the app and can only be turned off`}
  }
  if (addonManager.enabledDependents(id).length > 0) {
    return addonManager.disable(id)
  }

  const states = openStates()
  await waitForTools(states)
  if (changing) {
    return BUSY
  }

  const projects = saveProjects(states, `"${rec?.name ?? id}" was not uninstalled`)
  if (!Array.isArray(projects)) {
    return projects
  }

  // now, because an addon that is off has no undo storage registered
  for (const state of states) {
    state.toolstack.dropSteps(state.ctx)
  }
  clearUndoStorage()

  if (addonManager.isEnabled(id)) {
    const before = enabledAddons()
    for (const project of projects) {
      closeEditors(project, id)
    }

    const result = finishChange({projects, before, standIns: [], enabled: false}, addonManager.disable(id))
    if (addonManager.isEnabled(id) || result.reason === 'load-failed') {
      return result
    }
  } else {
    projects.forEach(restartHistory)
  }

  await addonManager.uninstall(id)
  return {ok: true}
}

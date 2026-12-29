# Turning an addon on or off while a project is open

Status: stages 1 to 4 are done. The plan was reviewed once by an agent with fresh context.

This plan fixes item W4 of the follow-up tasks in path.ux
(documentation/plans/property-followup-tasks.md). It also fixes three other faults that were found while
reproducing W4, because the fix for W4 would run into them.

## What goes wrong today

Every fault in this section was reproduced in the app on 2026-12-28, on commit `c7b215d1`.

### Addons and the open project

- **Turning an addon on does not bring its data back.** A project that holds LeafMesh data is opened
  while the `leafmesh` addon is off. The mesh becomes a `MissingDataBlock` and the tool mode a
  `MissingToolMode`. Turning the addon on changes neither.
  - Opening the project again brings the mesh back, but the tool mode stays a `MissingToolMode` until
    the app restarts.
  - The cause is the stand-in that `registerMissingStructGlobally` puts in the global nstructjs manager.
    `AddonAPI.register` calls `nstructjs.register`, which returns early when the name is taken.
- **Turning an addon off can make the project impossible to save.** `AddonAPI.unregister` removes the
  structs, but the open project still holds objects of those classes.
  - With LeafMesh data in the project, `createFile` throws `Unknown struct leafmesh.LeafMeshToolMode`.
  - With a UV editor open, `createFile` throws `Unknown struct uveditor.UVEditor`.

### Undo after the project has been reloaded from memory

A tool without its own undo (`light.new` is one) saves the project in memory and loads that copy on undo.
This replaces every data block. Two kinds of older undo step do not survive that, with no addon change
involved:

- **Dynamic topology strokes.** On `litemesh-cube`: make a stroke with dynamic topology on, add a light,
  and undo twice. The second undo aborts inside the engine and leaves the mesh half changed.
  - The most likely cause is numbering. `Mesh_serialize` renumbers the elements without gaps, and the mesh
    log finds elements by their old numbers.
  - A stroke that does not change the topology undoes correctly.
- **Moved vertices.** Select all vertices, move them, add a light, and undo twice. The second undo throws
  `Cannot read properties of undefined (reading 'setVertCo')`, and the vertices stay where they were.
  - `LiteMeshTransType` keeps the mesh object itself in its undo data, and that object is gone.
  - `LeafMeshTransType` does the same. That case has been read in the code but not run.

### The engine is loaded again each time `litemesh` is turned on

- `register` in addons/builtin/litemesh/src/main.ts calls `loadWasm()`, which creates a new engine with
  its own memory each time. The mesh log stays in the engine it was made in.
- After turning the addon off and on once and waiting a few seconds, a new stroke changes nothing.
- After turning it off and on twice, undoing a stroke throws `memory access out of bounds` or hangs the
  app.

## Approach

- An addon is turned on or off in three steps: save the project in memory, change the addon, and load the
  copy back.
- The copy is made with `createUndoFile` and loaded with `loadUndoFile`, which tools without their own undo
  already use.
- Loading reads each object as its real class or as a placeholder, depending on what is registered at
  that moment. This makes the same steps correct in both directions.
- `loadUndoFile` keeps the undo history, the screens, the file name and the save handle.
- The change is only as safe as undo after a reload, so stage 2 comes before it.

### Why older undo steps stay valid

- The checkbox in the settings editor changes the addon through an undoable tool (`DataPathSetOp`).
  Undoing that step runs the same change in the other direction, so an older step is reached only after the
  addon is back in its earlier state.
- Three routes do not have this protection, and stages 3 and 4 deal with them: other app instances on the
  page, uninstalling, and code that calls `addonManager` directly.

### What the prototype showed

The prototype wrapped `addonManager.enable` and `disable` from a test script. No app code was changed.

| Case                                                                                 | Result                                                                     |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| LeafMesh off, then on                                                                | The mesh comes back as its own class, and the project saves in both states |
| Project opened with `leafmesh` never turned on since the app started, then turned on | The mesh comes back                                                        |
| Checkbox off, undo, redo, on, undo                                                   | The addon, the saved setting and the mesh follow each step                 |
| Two strokes, turn `leafmesh` on, undo twice, redo twice                              | The vertex sums match the originals exactly                                |
| Two strokes, turn `litemesh` off and on once, undo twice, redo twice                 | The vertex sums match the originals exactly                                |
| The same with `litemesh` off and on twice                                            | Crash or hang, see above                                                   |

Saving and loading the 1.5 MB test project took about 0.4 s in total.

## Stage 1: load the engine once

Status: done.

- `register` calls `getWasm()`, which returns the engine that is already loaded. The first call still happens
  after `--backend` has been read.
- Test: tests/integration/litemesh_toggle.test.ts turns `litemesh` off and on twice, undoes and redoes older
  strokes, and makes a new one. It runs on both backends.
  - On the old build, all three checks fail with the wasm engine. With the native engine only the check that
    the engine stays the same fails, because its interfaces share one heap.
- If the first load fails, turning the addon off and on does not try again. The app has to be restarted.

## Stage 2: make undo survive a reload

Status: done.

- **Transforms.** The undo data of `LiteMeshTransType` and `LeafMeshTransType` holds the `lib_id` of the
  data block, and undo looks it up through `ctx.datalib`.
- **Cause of the crash.** A reload renumbered the elements. It also changed the order of the edges around a
  vertex and of the faces around an edge, the order of the attributes, and the slots of the weight pool.
  Attributes that an undone tool had set aside were lost. The mesh log depends on all of these.
- **Mesh log.** `Mesh.serialize_undo` in `sculptcore` makes the serializer write an undo copy, which keeps
  the numbers, the free slots, both orders and the attributes set aside.
  - `createUndoFile` and the LiteMesh tools that keep a copy of the mesh use it. Saved files keep their form
    and version.
  - The log now finds attributes by name and type, and translates weight slots between pools.
- **LeafMesh and UV tools.** The same problem was found by reading the code. UV undo refuses a mesh whose
  `topoStamp` differs, and a reload reset the stamp, so it would have done nothing. The undo copies of both
  mesh types now keep the stamp, and the LeafMesh copy keeps the handles and free slots.
- **Cost.** For a LiteMesh of 334,178 vertices, measured with both engines:
  - an undo copy takes about 0.4 s to write, and a saved file 1.3 to 1.4 s, because the copy uses the
    faster compression;
  - an undo copy takes 35 to 36 MB, and a saved file 19 MB. Undo files held in memory are larger than before.
- **Tests.**
  - sculptcore/tests/test_undo_reload.cc replays logged steps on a mesh and on its copy, also with vertex
    weights and an attribute set aside.
  - tests/integration/undo_reload.test.ts runs strokes, a symmetrize, moves and UV edits in the app, with
    reloads between the undo steps. It runs on both backends.
  - tests/unit/leafmesh/serialize.test.ts covers the LeafMesh undo copy.
- Three faults that do not need a reload were found and left for later, as W27 to W29 of the task list.

## Stage 3: change addons through one function

Status: done.

- Add `setAddonEnabled(id, enabled)` in a new file, scripts/core/addon_toggle.ts. `addonManager.enable` and
  `disable` stay as they are, for use before a project exists.
- The function does these things in order:
  1. If no project is open, call the manager and return.
  2. When turning off, switch every open editor of that addon, in all screens, to another editor the area
     already has or to the 3D view. Remove the addon's editors from the area's list.
  3. Save every mounted app instance with `createUndoFile`, because the class registries are shared by the
     page. If saving fails, leave the addon alone and return an error.
  4. When turning on, take every stand-in out of the global manager and keep them in a list.
  5. Call the manager.
  6. Load each copy back, also when the manager reported a failure.
  7. Put back each stand-in whose name is still free. A `MissingToolOp` in the undo history may be the only
     thing that uses it, and the copy does not contain the history.
- If loading throws, change the addon back and load the copy again. `loadUndoFile` takes its screens from the
  current `datalib`, which the failed load has replaced, so the function keeps the screens itself.
- The function checks `addonManager.isEnabled` rather than `ok` to learn the state. `disable` can return
  `ok: false` when the addon is already off.
- Loading is skipped when turning on if there were no stand-ins and no placeholders in the project. Both have
  to be checked: an addon that was never turned on has its structs registered when its module is imported, so
  it can have placeholders and no stand-in.
- **An addon whose engine is not loaded yet.** Boot tasks run only in `start()`. If `litemesh` was off at
  startup, its engine is not ready when the checkbox turns it on, and the copy cannot be loaded.
  - Run the boot tasks that the addon registered, and load the copy when they finish.
  - The project must not be edited or saved in between. Block input and autosave during the wait.
- Refuse to turn an addon on while the project has a `MissingDataBlock` with `_legacyStructIds` set. The
  message asks the user to turn the addon on first and then open the file.
- With several app instances, clear the undo history of the others. The change is not a step in their history.
- Call the function from the `enabled` checkbox in scripts/core/settings.ts. `DataPathSetOp.undo` only logs
  errors, so a change that fails during undo is shown to the user from here.
- Call `syncEnabledFlags()` after the settings are read again from disk, so that the checkbox shows the
  real state.

What differs from the list above:

- The project is saved before the editors are closed. The copy holds no screens, so the editors are not in the
  way, and a save that fails leaves everything as it was.
- A boot task can say that it has nothing to wait for. `litemesh` does so once its engine is loaded, so the
  change waits only the first time.
- With the `faber-leaf` distribution the engine is loaded even if the user has turned `litemesh` off, because
  the settings are applied after the boot tasks. The test for the wait therefore gives `leafmesh` a slow boot
  task.
- Loading is skipped only if no block type is missing from the project either.
- The history of the other instances is cleared without `clearUndoStorage`. All instances share the mesh log,
  and the active one still needs it. Their history starts again with a root step.
- The copy has the current file version, so loading it would drop `_legacyStructIds`. The function sets the mark
  again.
- If a change is reverted because loading failed, the editors that were closed stay closed.
- The test found another fault in scripts/core/settings.ts. When a settings file existed at startup, the stored
  flag of an addon did not follow the checkbox, because the state that changes are compared with shared its
  objects with the settings. It is a separate copy now.
  Entries of addons that this build does not have are dropped from both at startup, so they stay on disk.

Tests: tests/integration/addon_toggle.test.ts. All eight cases fail on the build before this stage. The strokes
case runs on both backends.

## Stage 4: the other callers

Status: done.

- **Uninstalling.** `uninstall` goes through the function. It cannot be undone, so it also clears the undo
  history of every instance, and the confirmation text says so.
  - Wait for `toolstack.idle()` and clear the history before the addon is turned off. Afterwards the mesh log
    is no longer registered for clearing.
  - Add a root step after clearing, as opening a file does.
- **Installing.** `loadInstalledAddons` imports the module before it enables the addon, and
  `inlineRegister` skips a class while its stand-in exists. Take the stand-ins out before the import and put
  back the free names after it. Then turn the addon on through the function.
- **Mounting a second app instance.** `settings._loadAddons` can change addons while the first instance has a
  project open. It uses the function in that case.
- **`handleArgv`, `unload` and a late `registerBuiltin`.** Check whether each can run with a project open, and
  write the answer here.

What differs from the list above:

- **Installing.** The project is saved before the module is imported, not after. The import registers the
  addon's own structs. If the new version stores its data differently, a copy saved after the import would
  describe the old data with the new layout.
  - Input and saving are blocked during the import, because the stand-ins are out.
  - If the project cannot be saved, or has data from an old file, the addon is installed but not loaded until
    the app starts again. The user is told.
  - An error while loading the addon is shown to the user. Before, it was only logged.
- **Mounting a second app instance.** It does not use the function. If another instance has a project open, the
  addons stay as they are, as in `syncFromDisk`. The reasons:
  - The change would reload the project of the first instance and clear its undo history.
  - Mounting is synchronous, and the function may have to wait for an engine.
  - The stored settings keep what is on disk, and apply when the app starts again.
- **Uninstalling.** Works in the same way for an addon that is already off. Its history is cleared too, because
  an undo step could try to turn it on again.

The answers for the other callers:

- **`handleArgv`** runs with the startup project open, so scripts/entry_point.js now turns on the addons that
  `validArgv` asks for through the function. No addon in the repo asks for it.
- **`unload`** has no caller. Its doc comment says that it is not for use with a project open.
- **A late `registerBuiltin`** happens only in tests. The app declares its builtin addons once, before the first
  project.

Found by reading the code, and not fixed or reproduced: an addon that is off has its structs registered from its
import at startup. If a project has data from a version with another layout, saving it while the addon is off may
describe the old data with the new layout.

Tests: four more cases in tests/integration/addon_toggle.test.ts, which use the buttons of the settings.

## Stage 5: tests and records

Status: the integration test exists since stage 3. The rest is not started. The tests of stages 1 to 4 land with
their stages.

- Check that tests/integration/addon_toggle.test.ts covers every row of the prototype table, plus:
  - the project saves after each change, with its tool stack;
  - an addon whose `register` throws leaves the project as it was;
  - a copy that fails to load keeps the screens;
  - `uv_editor` is turned off while a UV editor is open;
  - `litemesh` is off at startup and is then turned on;
  - two app instances.
- Run each case on the old build first. List here the cases that pass on both builds.
- Update the header comment of scripts/core/missing_addon.ts. documentation/addons.md is done.
- Tick the items in the path.ux task list.

## Not covered

- The tool mode that was active before an addon was turned off is not selected again when it returns.
- A `MissingToolOp` in the undo history stays one. The real tool would refuse undo anyway, because it was read
  from a file.
- An editor that was dropped because its addon was off does not come back.
- `addonManager.enable` and `disable` stay unsafe while a project is open. Their doc comments name
  `setAddonEnabled`.

## Review

The first draft was reviewed on 2026-12-28. These findings changed the plan:

- The crash after two changes of `litemesh` came from two engines. The draft suspected the mesh log code.
- Undo of dynamic topology strokes and of moved vertices breaks after any reload. The draft claimed that
  the user loses nothing.
- Editors moved into the same stage as the new function, because the project cannot be saved without that part.
- Stand-ins are put back after loading. The draft would have made a project with a `MissingToolOp` impossible
  to save.
- Replacing a `MissingToolOp` with its real tool was dropped, because it gains the user nothing.

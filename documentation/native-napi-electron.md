# Native N-API sculptcore backend (vs. WASM)

> **Shell:** the desktop shell is **NW.js** (the `nwjs/` workspace); the Electron
> shell was removed. The native addon is built for the NW.js ABI
> (`node sculptcore/make.mjs build node` → default `--runtime nw`, cmake-js `-r nw`);
> detection keys off `process.versions.nw`. The N-API model is shell-agnostic —
> NW.js and Electron both embed Node + V8 with the same sandbox rules — so the
> original Electron-era design carried over unchanged.

`sculptcore` (the C++20 mesh/sculpt engine under `sculptcore/`) is consumed
from the TypeScript app through **two interchangeable runtime backends behind a
single JS API**:

- **WASM** — the browser path. The engine is compiled to WebAssembly by
  Emscripten; a TypeScript runtime bridges JS↔C++ by treating WASM linear
  memory as flat typed arrays.
- **Native N-API** — the NW.js (desktop) path. The engine is compiled to a native
  Node addon (`.node`); a C++ N-API runtime bridges JS↔C++ by reading the
  `litestl::binding` reflection descriptors directly and dereferencing real
  `void*`s.

Both satisfy the same `IWasmInterface` (`sculptcore/typescript/api/wasm.ts`),
so app code is backend-agnostic. The native path is **opt-in** (default off);
the browser is always WASM.

This document explains how the native path works and how it differs from WASM.
The implementation plan and live status are in
[`plans/native-electron.md`](plans/native-electron.md); the NW.js CLI that
boots the app on either backend is in
[`native-electron-test-harness.md`](native-electron-test-harness.md).

---

## Why two backends

The WASM bridge (`sculptcore/source/litestl/binding/typescriptRuntime/`) is
intrinsically **32-bit**: a C++ pointer crosses into JS as a `number`, and the
runtime reads/writes fields with `HEAP32[(ptr + offset) >> PTRSHIFT]` over a
`Uint32Array` view of linear memory. It also re-implements C++ reflection in JS
because WASM exposes nothing but flat memory plus a handful of `LSTL_*` C
helper functions.

For the desktop (NW.js) build we want native performance and 64-bit
correctness. Rather than make the JS runtime bigint/64-bit clean, the native
path adds a **second runtime implemented in C++** that reuses the existing
`litestl::binding` descriptors in-process. The key consequence:

> **Real `void*` pointers never cross into JS as numbers on the native path.**
> C++ does every dereference. The whole class of "audit pointers for 64-bit /
> bigint truncation" problems simply does not exist here.

---

## Side-by-side model

| Concern | WASM backend | Native N-API backend |
|---|---|---|
| Engine artifact | `build/sculptcore.wasm` + `sculptcore.js` glue (Emscripten/Embind) | `build/native-node/sculptcore_node.node` (cmake-js, clang) |
| Where it runs | Browser (and Node for tests) | NW.js renderer (`require`'d) |
| Reflection | Re-implemented in JS over a serialized offset table (`LSTL_GetBindingInfo`) | Reads `litestl::binding` descriptors directly in C++ |
| A bound object | JS wrapper holding `ptr: number` | JS class instance with `napi_wrap`'d C++ `void*` + `StructType*` |
| Field read/write | `HEAP32[(ptr+off) >> shift]` etc. on linear memory | `*(T*)(ptr + member.offset)` in C++ |
| Pointer in JS | a `number` (32-bit) | never — opaque wrapped object only |
| Method call | marshal args into heap + `LSTL_Method_Invoke` | litestl's `Runtime` marshals args → C++, calls the descriptor's `MethodThunk` |
| Bulk data (vertex buffers) | `new Uint8Array(HEAPU8.buffer, ptr, len)` — true zero-copy view | one-shot **copy** into a sandbox-internal ArrayBuffer (see V8 sandbox below) |
| Object identity key | the numeric `.ptr` | `objectAddress(obj)` — C++ address as an opaque key |
| Tooling | Emscripten, `make.mjs build wasm` | cmake-js + raw C N-API, `make.mjs build node` |

---

## Build

```
node sculptcore/make.mjs configure node  # cmake-js configure into build/native-node/ (also run on demand by `build node`)
node sculptcore/make.mjs build node       # build build/native-node/sculptcore_node.node
node sculptcore/make.mjs build node --smoke  # build, then load in NW.js and call version()/bindingCount()
```

How it differs from the plain native build (`make.mjs build native` →
`build/native`):

- The `sculptcore_node` target is a CMake `MODULE` in the **root**
  `CMakeLists.txt`, gated on `DEFINED CMAKE_JS_VERSION` so a plain
  `make.mjs configure native` never sees it. Entry point:
  `sculptcore/source/napi/napi_entry.cc`.
- `make.mjs configure node` uses **cmake-js** for *configure* (`-r nw`) — it
  provides the NW.js N-API headers + `node.lib` and injects the `CMAKE_JS_*`
  variables — then `make.mjs build node` builds just `--target sculptcore_node`
  with the clang toolchain into a separate `build/native-node/` dir (cmake-js's
  `/MT` CRT, kept consistent within the addon, leaving `build/native`
  untouched). `build node` runs the configure step itself if the dir isn't
  configured yet.
- The NW.js version is read from the repo-root `package.json` `nw` dep. Re-run
  `make.mjs build node` after an NW.js bump to ABI-rebuild against the new headers.
- **NW.js header provisioning:** cmake-js's built-in NW.js download points at the
  legacy `node-webkit.s3.amazonaws.com` mirror, which 404s for current releases
  (leaving an empty `nw.lib` the linker rejects). `make.mjs`'s `provisionNwjsCache`
  pre-populates cmake-js's per-version cache from **`dl.nwjs.io`** instead
  (`node-v<ver>.tar.gz` headers + `x64/node.lib`, mirrored to `nw.lib` since NW.js
  0.111.3+ is node-ABI and ships no separate `nw.lib`), so cmake-js skips its own
  broken download. Idempotent.

### Toolchain gotchas (de-risked in `sculptcore/spike/napi/`)

- **Raw C N-API, not node-addon-api.** The spike found node-addon-api's C++
  `CallbackInfo::Length()` returns garbage under this repo's clang-on-Windows
  toolchain (at both `-O0` and `-O3`); the raw `node_api.h` C ABI is correct.
  Only `cmake-js` was added as a dev dependency.
- **clang targets the MSVC ABI** on Windows (under vcvars via
  `configureEnv.mjs`), so it links NW.js's MSVC `node.lib` fine — but
  cmake-js passes `/DELAYLOAD:NODE.EXE` in `link.exe` syntax, which the clang++
  driver rejects. Re-add it via CMake `LINKER:/DELAYLOAD:node.exe` +
  `delayimp.lib`.

---

## Runtime architecture

The native runtime has two halves:

- **litestl's binding runtime** (`sculptcore/source/litestl/binding/napi/`, CMake
  target `binding_napi`, class `litestl::binding::napi::Runtime`) turns the
  `litestl::binding` descriptors into JS classes. It owns construction, members,
  methods, containers and argument checking, and it is shared by every litestl host.
  Fix reflection behavior there, not in sculptcore.
- **sculptcore's own exports** (`sculptcore/source/napi/`) are free functions that
  wrap the engine's C API, bulk data reads and diagnostics.

```
napi_entry.cc             module entry: initBindings(), new Runtime(env, getBindingManager()), both installExports calls
napi_exports.h/cc         declarations and the export table for sculptcore's own functions
napi_introspection.cc     version, bindingCount, structNames, structInfo
napi_vector_bridge.cc     vectorItems, vectorView, int/floatVectorAssign, pointerBytes, objectAddress
napi_mesh_vdm.cc          mesh and VDM factories and operations
napi_spatial_multires.cc  sculpt layers, multires, requested attributes
napi_gpu_brush.cc         GPU brush session
napi_debug.cc             allocator dumps, stdout redirect, crash self-test
napi_smoke.cjs            smoke-test body, loaded in a hidden NW.js window by `make.mjs build node --smoke`
```

At module init (`napi_entry.cc`):

1. `initBindings()`, the same `extern "C"` call the WASM loader makes, populates the
   global `litestl::binding` registry.
2. One `Runtime`, which lives for the process, installs litestl's exports:
   `construct`, `constructWith`, `getFunction`, `getStatic`, `getClass`,
   `bindingKeys`, `getMemSize` and the rest of `IBindingBackend`
   (`litestl/binding/typescriptRuntime/backend.ts`).
3. `sculptcore::napi::installExports` adds sculptcore's functions next to them. Each
   callback receives the `Runtime` as its callback data and wraps engine pointers
   with `rt->wrap(...)`.

litestl builds `binding_napi` only when it finds `node_api.h` under
`LITESTL_NODE_API_HEADERS/include`. sculptcore's root `CMakeLists.txt` copies the
N-API headers that cmake-js downloaded into that layout, so both halves compile
against the same NW.js headers.

> **Adding a new N-API method is a 4-place change.** A method exported from
> `source/napi/` (declared in `napi_exports.h`, listed in `installExports` in
> `napi_exports.cc`) is invisible to the app until it's threaded through the TS
> layer: (1) add it to the `NativeAddon` type (`typescript/api/nativeBackend.ts`),
> (2) add a `NativeManager` method that calls `this.addon.<name>(...)`, and (3) —
> easy to forget — add the entry to `makeNativeInterface` in
> `typescript/api/nativeManager.ts`, the object the app actually consumes as the
> `IWasmInterface`. Name the manager/interface entry to match the WASM
> `INeededWasm` member (`LSTL_*`, `Mesh_*`, …) so both backends are true
> drop-ins. A method registered on a bound struct needs none of this.

### Bound objects

- Each struct gets one JS class, built on first use and keyed by its full name, with
  an accessor per member and a function per method.
- `napi_wrap` attaches a `Wrapped {ptr, st, owning, ...}` to the instance. The
  `void*` is never exposed to JS.
- An embedded struct member reads as a non-owning wrapper at the inner address. A null
  pointer reads as `undefined`, and `int64` is a BigInt.
- `[Symbol.dispose]()` destroys an owning instance immediately and can be called
  twice. It does nothing on a non-owning wrapper. The GC finalizer covers owning
  instances that were not disposed.

### Vectors and arrays

- A Vector or fixed-size array member (`gpu.buffers`, `float3.vec`) reads as a live
  array-like view with `length`, index get/set and an iterator. Writes go straight to
  C++ memory.
- Every read of such a member builds a new view, so read it once and keep it in a
  local in hot loops.
- A method that returns a Vector by value returns a plain JS array.
- A Vector made by `construct` is a bound object, usable as an out-param.
  `NativeManager.getBoundVector` turns it into a view through `vectorItems`.
- An array or view passed where a method takes a Vector is copied in, so the method's
  writes are lost. Pass a constructed Vector to receive results.
- `NativeManager.findVectorClass(elem)` finds the Vector by its registered name
  (`litestl::util::Vector<ELEM,4>`) and returns `undefined` when it isn't registered.
  Register the instantiation in C++ to make a new element type available.

### Argument checks

litestl throws a `TypeError` for a wrong argument count, a non-number where a number is
expected, or a bound object of the wrong struct. A null pointer argument is `undefined`
or `null`. The number `0` is rejected.

### Native factory free-functions

The WASM build gets these via Embind glue. The native addon exports them directly;
they call the engine's `extern "C"` functions and wrap the returned pointers. Examples
are `meshCreateCube`, `meshBuildSpatialTree`, `spatialTreeFree` and `meshFree`.

---

## The V8 sandbox: no zero-copy bulk reads

This is the single most important native-vs-WASM difference for performance.

WASM hands JS a raw pointer into linear memory, so a vertex buffer is a true
zero-copy view: `new Uint8Array(HEAPU8.buffer, ptr, len)`.

NW.js enables the **V8 sandbox**, which **forbids external (out-of-sandbox)
ArrayBuffers** — `napi_create_external_arraybuffer` returns
`napi_no_external_buffers_allowed`. So the native bulk-data path (`vectorView`,
`pointerBytes`) falls back to a **one-shot copy** into a sandbox-internal
ArrayBuffer:

- still O(1) napi calls + one `memcpy` per buffer (vastly better than a napi
  getter per element), but **not zero-copy**.
- the copy is **read-only** — writes to a `vectorView` do **not** propagate back
  to C++. (Per-index Array members *do* write back, because they index C++
  memory directly without an ArrayBuffer.)
- factor the per-frame copy into perf budgets; prefer fewer/larger buffers.
  True zero-copy would require native GPU upload, keeping the bytes in C++.

---

## Backend selection & the de-numbered boundary

### Selecting the backend

```ts
// nativeBackend.ts
nativeBackendRequested()  // insideDesktopShell (process.versions.nw|electron) && globalThis.__SCULPTCORE_BACKEND === 'native'
loadNativeAddon()         // require()s the .node in the renderer; undefined in the browser
```

`loadWasm()` (`wasm.ts`) branches on `nativeBackendRequested()` *before* loading
WASM. When the addon is present it builds a `NativeManager`-backed
`IWasmInterface` and returns that instead of instantiating the WASM module;
otherwise it logs and falls back to WASM (non-breaking).

The `--backend native` CLI flag (NW.js test harness) sets
`globalThis.__SCULPTCORE_BACKEND` *early in `entry_point.js`*, before the first
`loadWasm()` — the harness's normal post-init handling is too late for that
first load.

### `NativeManager` — addon primitives → `BindingManager` shape

`nativeManager.ts` wraps the addon into the surface app code expects:

- `construct` / `constructWith` (via `get(name).findConstructor` and
  `findVectorClass(...).findDefaultConstructor` shims — the native backend has
  no rich `Constructor`/`StructType` objects, so these shims just carry the
  names the addon needs).
- `getBoundVector` → the addon's live view of a constructed Vector (`vectorItems`).
  Vector members and returned Vectors are array-like already and pass through.
- `Mesh_createCube` / `Mesh_buildSpatialTree` / `SpatialTree_free` /
  `Mesh_free`.
- `float2`/`float3` rings (reusing the Array-member support), mirroring
  `wasm.ts`'s cacherings.

`makeNativeInterface()` assembles the partial `IWasmInterface`: `gpu` is lazy so
boot never constructs `GPUManager`, and the WASM-heap fields (`HEAPF32`,
`_rawAlloc`, …) are intentionally **absent** — only sculpt/heap paths touch
them, and those were de-numbered to go through the backend-agnostic seams below.

### The `SculptHandle` boundary

`SculptHandle` (`wasm.ts`) is the opaque bound-object type: a numeric heap
pointer on WASM, a wrapped C++ object on native. App code must treat it as
opaque (**never read `.ptr` as a number**) and pass it back through the
backend-agnostic helpers. The de-numbered sites:

- `getBoundVector(name, handle)` — takes the handle, not a number (WASM unwraps
  `.ptr` internally; native forwards the wrapper).
- the `Mesh_*` / `SpatialTree_free` factories — wrapper objects, no numeric ptr.
- **bulk data** (`scripts/webgpu/batch.ts` *and* `api/gpuExecutor.ts`):
  `bufferBytes(buf, len)` = WASM `HEAPU8` view vs native `pointerBytes`;
  `bufferKey(buf)` = WASM `.ptr` vs native `objectAddress`.
- `litemesh.ts rayCast` — passes ray endpoints as bound `float3`s through the
  `wasm.float3(...)` ring instead of `_rawAlloc`/`HEAPF32` heap poking.

> **Never throw on the bulk-data seam.** Native `bufferBytes` returns an *empty*
> `Uint8Array` for a not-yet-filled buffer rather than throwing — WASM's
> `new Uint8Array(heap.buffer, ptr, 0)` is a harmless empty view, and the first
> frame races the spatial tree's GPU-buffer fill. A throw there is caught by
> `drawObjects` as a mere warning and silently aborts the whole pass (mesh *and*
> overlays vanish).

The `typescriptRuntime/*` WASM runtime is **left unchanged** — it stays wasm32 /
number-based by design.

---

## Parity testing

`tests/integration/sculptcore_parity.test.ts` (Jest, under `pnpm test`) boots
the real app headlessly once per backend
(`--headless --backend {wasm,native} --gen-scene litemesh-cube --scene-arg
subdiv=8 --dump <tmp> --exit`) and diffs the two structured dumps with a
tolerant numeric diff (`ATOL=1e-5`, `RTOL=1e-4`).

`dumpScene()` (`scripts/core/test_harness.ts`) captures, per LiteMesh: scalar
counts, the spatial **leaf count** (topology), and a float32 **signature** of
each populated GPU vertex buffer (`{size, elemsize, floatCount, sum, sumAbs,
min, max, sample[32]}`), read through the bulk-data seam off the LiteMesh's own
`.wasm` field (so `scripts/core` imports no sculptcore). `position`/`normal`/
`color`/`uv` + `leafCount` come back **byte-identical** across backends.

> Vertex `co` (`BuiltinAttr<float3>`) is **not** JS-readable on native, so the
> comparable geometry is the **GPU buffers**, not raw positions.

The test **self-skips with a logged reason** when the app bundle or the native
`.node` is absent, so CI without the clang/cmake-js toolchain stays green.

`tests/integration/sculptcore_brushes.test.ts` reuses the same boot path for
**behavior** (not parity): `--eval "__brushTest()"` runs the scripted stroke
driver (`scripts/lite-mesh/litemesh_brushtest_support.ts`), whose result is
reflected into the dump as `brushtest`. It asserts invert direction, mask
gating, brush.color piping, draw-sharp boundedness, and accumulate defaults,
per backend. Same self-skip rules.

`tests/integration/sculptcore_boundary.test.ts` does the same for the
**boundary constraint system**: `--eval "__boundaryTest()"`
(`scripts/lite-mesh/litemesh_boundarytest_support.ts`) marks three seam paths
with the real `litemesh.mark_seam` ToolOp, then watches the connected polyline
graph of all boundary-flagged edges through `Mesh::boundaryGraphStats`
(`[flaggedEdges, graphVerts, non2ValenceVerts, components]`). Non-2-valence
vertex count and component count are invariant under feature-preserving
remeshing, so the test asserts they survive a dyntopo stroke over the seams
(while `flaggedEdges` growth proves the remesher split seam edges), that a
non-dyntopo stroke changes nothing, and that toolstack undo/redo (marking) and
MeshLog undo/redo (strokes) restore the stats exactly, per backend.

---

## Known watch-items

- **Identity cache (deferred).** There is no `Map<void*, napi_ref>` identity
  cache yet — `getBoundPointer` mints a fresh wrapper per call (matching the
  WASM runtime's no-cache behavior). A transient boot-time-GC garbage read (the
  first native read after a GC-heavy scene build occasionally yields a denormal
  double — a pointer reinterpreted as bits, not a real float read) is tied to
  this; it does not reproduce in steady state (0/2000 floats, 0/1000 addresses
  clean under GC). The identity cache is the likely fix.
- **Vector surface is minimal** — `length` / indexed get / iterator. The full
  `Array` method surface (map/filter/reduce/…) and allocation/ownership
  semantics are explicitly deferred and stub/throw loudly.

## Debugging tips

- **stdout/stderr work in NW.js.** NW.js merges the Node + browser contexts into
  one window, so a native `printf` / `sc_napi_logf` and the renderer's
  `console.log` reach the launching terminal normally. The Electron-era
  workarounds for its broken renderer fds — `freopen`/`redirectStdout`,
  routing native logs to the DevTools console, flushing per-stage markers to
  disk — should no longer be needed; prefer plain stdout/stderr.
- A native `abort()` **bypasses JS try/catch**, so `napi_smoke.cjs` flushes
  a per-stage marker to disk to localize crashes.
- When a render goes blank, **check for a swallowed JS throw first** (it hides
  as a `drawObjects` warning) before suspecting a GPU validation error —
  capture both via `console` warnings *and*
  `device.pushErrorScope('validation')`.
- `execBrush` freezes topology for DRAW; re-walking the tree before thawing
  crashes natively. The app thaws via `mesh.recalc_normals()` (auto-thaws)
  post-stroke. Re-`update`ing the tree with a *different* `GPUManager` won't
  refill buffers (the tree isn't dirty for it) — reuse one manager.
</content>
</invoke>

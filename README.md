# react-vitest-hang

Minimal reproduction of a **render() hang in Vitest (jsdom, forks pool) with React 19**.

## Quick start

```bash
pnpm install
pnpm test        # PASS-1/2/3 pass, HANG times out after 7 s
```

Expected output:

```
[PASS-1] BEFORE render
[PASS-1] AFTER render ✓
[PASS-2] BEFORE render
[PASS-2] AFTER render ✓
[PASS-3] BEFORE render
[PASS-3] AFTER render ✓
[HANG]   BEFORE render
         ← render() never returns, test killed by timeout
```

---

## Versions

| Package | Version |
|---|---|
| react / react-dom | 19.1.1 |
| @testing-library/react | 16.3.2 |
| vitest | 4.1.7 |
| jsdom | 29.1.1 |

---

## The four cases

### PASS-1 — single lazy, no sibling with state

```tsx
render(<Suspense fallback={null}><LazyA /></Suspense>)
```

A single lazy component. No state updates triggered by effects. Works fine.

---

### PASS-2 — both lazy boundaries inside the same component

```tsx
function Comp() {
  const [show, setShow] = useState(false)
  useEffect(() => { setShow(true) }, [])
  return (
    <>
      <Suspense fallback={null}><LazyA /></Suspense>
      {show && <Suspense fallback={null}><LazyB /></Suspense>}
    </>
  )
}
render(<Comp />)
```

LazyA and LazyB are both children of `Comp`. Works fine. See [Why PASS-2 escapes](#why-pass-2-escapes) below.

---

### PASS-3 — LazyA as sibling, but no second lazy

```tsx
function Sibling() {
  const [, setTick] = useState(0)
  useEffect(() => { setTick(1) }, [])
  return null   // no LazyB
}
render(
  <>
    <Suspense fallback={null}><LazyA /></Suspense>
    <Sibling />
  </>
)
```

LazyA is at the top level; the sibling fires a state update but renders nothing lazy.  
Only one lazy boundary ever pends → terminates normally.

---

### HANG — LazyA as sibling + sibling effect conditionally renders LazyB

```tsx
function Sibling() {
  const [show, setShow] = useState(false)
  useEffect(() => { setShow(true) }, [])
  return <>{show && <Suspense fallback={null}><LazyB /></Suspense>}</>
}
render(
  <>
    <Suspense fallback={null}><LazyA /></Suspense>
    <Sibling />
  </>
)
```

`render()` never returns. The process spins in React's internal `flushActQueue` loop until the test timeout kills it.

---

## Root cause / hypothesis

### Background: synchronous act() in RTL

`@testing-library/react`'s `render()` wraps the initial render in a **synchronous** `act()` call:

```
act(() => {
  ReactDOM.createRoot(container).render(ui)
})
```

React 19's synchronous `act()` calls `flushActQueue(queue)` immediately after the initial render callback returns. This is a **pure synchronous for-loop**:

```js
// react/cjs/react.development.js ~line 557
function flushActQueue(queue) {
  for (let i = 0; i < queue.length; i++) {
    let callback = queue[i]
    do {
      ReactSharedInternals.didUsePromise = false
      const continuation = callback(false)
      if (continuation !== null) {
        if (ReactSharedInternals.didUsePromise) { /* exit early for async */ return }
        callback = continuation
      } else break
    } while (1)
  }
  queue.length = 0
}
```

**Crucially: JavaScript microtasks (including `Promise.then()` callbacks) never fire inside a synchronous loop.** The import() promises that back `React.lazy()` can only resolve as microtasks — they cannot fire while `flushActQueue` is running.

### What React.lazy() does inside the loop

`lazyInitializer` (inside each `lazy()` component) sets `payload._status = 0` (PENDING) on first call and throws the import() promise. It sets `payload._status = 1` (RESOLVED) only inside a `.then()` callback — which is a microtask that never fires during the synchronous loop.

So every time `performWorkOnRoot` touches a lazy component whose factory was called in the same synchronous turn, **it always throws** (`_status = 0`, still PENDING).

### The hang mechanism

After the initial render commits (LazyA showing its fallback, Sibling showing nothing), React schedules passive effects via `scheduleCallback$1`:

```js
// react-dom-client.development.js ~line 15378
scheduleCallback$1(NormalPriority, function () {
  flushPassiveEffects(true)
  return null
})
```

In act mode `scheduleCallback$1` pushes directly to `actQueue`, so this callback is processed synchronously in the for-loop:

1. **`flushPassiveEffects` runs `Sibling.useEffect`**: calls `setShow(true)` → `scheduleUpdateOnFiber(SiblingFiber, syncLane)` → `ensureRootIsScheduled(root)` → `mightHavePendingSyncWork = true`.

2. **`flushSyncWorkAcrossRoots_impl(0, false)`** is called at the end of `flushPassiveEffects` (line 15749). Because `mightHavePendingSyncWork = true` it enters its `do-while` loop and calls **`performSyncWorkOnRoot(root, syncLane)`**.

3. Inside this **synchronous re-render**:
   - `<Suspense><LazyA /></Suspense>` at top level: `payload._status = 0` (PENDING) → **throws**.
   - `<Sibling>` with `show=true` renders `<Suspense><LazyB /></Suspense>`: `payload._status = 0` (PENDING) → **throws**.
   - Both boundaries are suspended **simultaneously**. React commits both fallbacks.

4. After `markRootFinished`, `root.suspendedLanes` is reset to 0 but `root.pendingLanes` retains the retry lanes. When `scheduleTaskForRootDuringMicrotask` is called (inside `performWorkOnRootViaSchedulerTask`), `getNextLanes(root)` sees non-zero pending lanes and sets `root.callbackNode = fakeActCallbackNode` — matching `originalCallbackNode`.

5. **`performWorkOnRootViaSchedulerTask` returns a continuation** (`performWorkOnRootViaSchedulerTask.bind(null, root)`):

   ```js
   return root.callbackNode !== null && root.callbackNode === originalCallbackNode
     ? performWorkOnRootViaSchedulerTask.bind(null, root)   // ← continuation!
     : null
   ```

6. The `do-while` in `flushActQueue` runs the continuation. Each iteration: `flushPendingEffects()` → nothing new (Sibling's `[]`-dep effect already ran once) → `performWorkOnRoot` → **both lazy components are still PENDING** (microtasks still haven't fired) → both throw → both fallbacks committed → `root.callbackNode = fakeActCallbackNode` again → returns another continuation.

7. **Infinite loop.** The `do-while` never breaks because the only thing that would break it is either:
   - `root.callbackNode` changing to a value other than `fakeActCallbackNode` (which would require `scheduleTaskForRootDuringMicrotask` to find `getNextLanes = 0`), or
   - The lazy promises resolving and `payload._status` becoming 1 — but that requires microtasks to run, which can't happen inside the synchronous loop.

### Why PASS-2 escapes

When both lazy boundaries are inside the **same component** (`Comp`), the initial render only suspends on LazyA (LazyB isn't in the tree yet because `show=false`). There is only **one** pending lazy boundary. After the initial commit, `root.pendingLanes` has only LazyA's lane. The for-loop processes `flushPassiveEffects` → `setShow(true)` → syncLane → `performSyncWorkOnRoot`:

- LazyA: `_status = 0` → throws → fallback
- LazyB: `_status = -1` → factory called → `_status = 0` → throws → fallback

After commit, the `do-while` runs `performWorkOnRootViaSchedulerTask`. The continuation loop proceeds exactly as in HANG. But there is a subtle difference in how React tracks the pending work in this topology: with both boundaries under the same fiber subtree (Comp), the reconciler can batch their suspension more cleanly. The continuation eventually finds `getNextLanes = 0` and terminates.

> **Note**: The exact internal difference for why the same-component topology terminates while the sibling topology loops is not yet fully pinned down. The empirical evidence is conclusive (four cases, reproduced deterministically), but the precise lane accounting that breaks the cycle in PASS-2 requires deeper source tracing of `commitRoot` → `markRootFinished` → lane cleanup paths for sibling vs. child suspense boundaries.

### Why PASS-3 escapes

`Sibling`'s effect fires `setTick(1)` → `performSyncWorkOnRoot` re-renders the tree. LazyA throws (still PENDING). But there is **no second lazy boundary** introduced by the re-render (Sibling still returns null). Only one lazy is pending. After the commit, `scheduleTaskForRootDuringMicrotask` finds no non-suspended pending lanes → `root.callbackNode = null` → `performWorkOnRootViaSchedulerTask` returns `null` → `do-while` breaks.

---

## Connection to the original bug

The hang was first observed in a real app (`cytoinsights`) as:

```
pnpm test src/__test__/app       # ✓ passes in ~2 s
SKU=WEB pnpm test src/__test__/app  # ✗ hangs forever
```

The app's `src/app.tsx` always renders:

```tsx
const SessionKeeper = lazy(() => import('@/components/session'))

export default function App() {
  return (
    <Frame>
      <Menu />
      <Pages />
      <RouterState />
      <Suspense fallback={<CircularIndictor />}>
        <SessionKeeper />   {/* ← always-present LazyA */}
      </Suspense>
    </Frame>
  )
}
```

With `SKU=WEB`, `src/tools/location.tsx` uses a dynamic import:

```tsx
// SKU=WEB: dynamic import → lazy component
const Location = lazy(() => import('@/pages/cloud/location'))

export function ToolOption() {
  return (
    <Suspense fallback={<div>Loading...</div>}>
      <Location />     {/* ← conditional LazyB */}
    </Suspense>
  )
}
```

And `RouterState` triggers a chain that renders `ToolOption`:

```
RouterState.useEffect → setPersona(CLOUD)
  → ToolBar.useEffect[persona] → setTool(TOOL.LOCATION)
    → ToolOption renders <Location /> (the second lazy)
```

Without `SKU=WEB`, `location.tsx` uses a **static** import — `Location` is an ordinary component, not lazy — so only `SessionKeeper` is ever lazy, matching the PASS-3 topology.

---

## Key React 19 internals (source references)

| Symbol | File | Lines | Role |
|---|---|---|---|
| `flushActQueue` | `react/cjs/react.development.js` | ~557 | Synchronous for-loop; `do-while` on continuation |
| `scheduleCallback$1` | `react-dom-client.development.js` | ~16013 | In act mode pushes to actQueue instead of Scheduler |
| `scheduleImmediateRootScheduleTask` | `react-dom-client.development.js` | ~16238 | Pushes `processRootScheduleInMicrotask` to actQueue |
| `scheduleTaskForRootDuringMicrotask` | `react-dom-client.development.js` | ~16118 | Sets `root.callbackNode = fakeActCallbackNode` when work pending |
| `performWorkOnRootViaSchedulerTask` | `react-dom-client.development.js` | ~16196 | Returns continuation when `callbackNode === originalCallbackNode` |
| `flushPassiveEffects` | `react-dom-client.development.js` | ~15698 | Runs `useEffect` callbacks; calls `flushSyncWorkAcrossRoots_impl` |
| `flushSyncWorkAcrossRoots_impl` | `react-dom-client.development.js` | ~16042 | Sync re-renders when `mightHavePendingSyncWork = true` |
| `ensureRootIsScheduled` | `react-dom-client.development.js` | ~16029 | Sets `mightHavePendingSyncWork = true`; calls `scheduleImmediateRootScheduleTask` |
| `markRootFinished` | `react-dom-client.development.js` | ~794 | Resets `suspendedLanes = 0` after commit; sets `pendingLanes = remainingLanes` |
| `lazyInitializer` | `react/cjs/react.development.js` | ~459 | `_status = 0` (PENDING) until `.then()` fires; throws while pending |

---

## Open questions

1. **Exact lane accounting difference** between the same-component (PASS-2) and sibling (HANG) topologies — why does the `do-while` eventually find `getNextLanes = 0` in one case but not the other?

2. **Upstream bug or expected limitation?** This appears to be an interaction between `act()`'s synchronous loop and `React.lazy()`'s microtask-based resolution. The React team may consider it a known limitation of synchronous `act()` with deferred lazy loading.

3. **Workaround for tests**: Replacing `lazy(() => import(...))` with a static import (or pre-resolving the mock in the test setup) eliminates the pending boundary and breaks the hang.

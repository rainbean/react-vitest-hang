/**
 * Minimal reproduction: React 19 + Vitest jsdom — render() hangs forever.
 *
 * Each test creates fresh lazy() instances so module-cache state does not bleed
 * between cases (lazy() stores resolution status on the payload object itself).
 *
 * See README.md for a full explanation of the root cause.
 */
import { Suspense, lazy, useEffect, useState } from 'react'
import { render } from '@testing-library/react'
import { afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'

afterEach(() => cleanup())

// ─── PASS-1 ──────────────────────────────────────────────────────────────────
// Single lazy component — no state, no sibling. Acts as a baseline.
it('PASS-1 — single lazy, no sibling effect', () => {
  const LazyA = lazy(() => import('./lazy-a'))
  process.stdout.write('[PASS-1] BEFORE render\n')
  render(<Suspense fallback={null}><LazyA /></Suspense>)
  process.stdout.write('[PASS-1] AFTER render ✓\n')
})

// ─── PASS-2 ──────────────────────────────────────────────────────────────────
// Both lazy boundaries live INSIDE the same component.
// When setShow(true) fires from the effect, LazyA has already resolved
// (its import() .then() fired as a microtask before flushPassiveEffects ran),
// so only one lazy boundary is ever pending at a time.
it('PASS-2 — both lazy inside same component', () => {
  const LazyA = lazy(() => import('./lazy-a'))
  const LazyB = lazy(() => import('./lazy-b'))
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
  process.stdout.write('[PASS-2] BEFORE render\n')
  render(<Comp />)
  process.stdout.write('[PASS-2] AFTER render ✓\n')
})

// ─── PASS-3 ──────────────────────────────────────────────────────────────────
// LazyA as a top-level sibling, but the sibling component does NOT render LazyB.
// The sibling's useEffect fires a state update that re-renders only non-lazy UI.
// One lazy boundary, no concurrent second suspension → no hang.
it('PASS-3 — LazyA at sibling level, sibling effect, no LazyB', () => {
  const LazyA = lazy(() => import('./lazy-a'))
  function Sibling() {
    const [, setTick] = useState(0)
    useEffect(() => { setTick(1) }, [])
    return null
  }
  process.stdout.write('[PASS-3] BEFORE render\n')
  render(
    <>
      <Suspense fallback={null}><LazyA /></Suspense>
      <Sibling />
    </>,
  )
  process.stdout.write('[PASS-3] AFTER render ✓\n')
})

// ─── HANG ────────────────────────────────────────────────────────────────────
// LazyA as a top-level sibling + a sibling component whose useEffect conditionally
// renders LazyB.  render() never returns — the process must be killed by the timeout.
//
// Why: RTL's render() calls synchronous act(), which calls flushActQueue().
// flushActQueue runs synchronously — JavaScript microtasks (including import() .then()
// resolution callbacks) cannot fire inside it.  During the queue loop,
// flushPendingEffects() runs the sibling's useEffect, which calls setShow(true).
// That state update causes flushSyncWorkAcrossRoots_impl to do a synchronous
// re-render.  In that re-render:
//   • LazyA's Suspense boundary is encountered — its payload._status is still
//     PENDING (0) because its .then() hasn't fired as a microtask yet.  It throws.
//   • LazyB's Suspense boundary is now visible (show=true) and also PENDING (0)
//     for the same reason.  It also throws.
// Both boundaries suspend simultaneously in the synchronous render loop.
// React's actQueue callback (performWorkOnRootViaSchedulerTask) keeps returning
// a non-null continuation because scheduleTaskForRootDuringMicrotask finds
// pending work after each pass (the pending lanes never clear while both lazy
// promises are unresolved inside the sync loop).  The do-while in flushActQueue
// spins forever.
//
// PASS-2 escapes this because both lazy boundaries are in the SAME component:
// when setShow fires and re-renders happen, the "already-pending" LazyA was the
// only thing pending in the first render pass.  The topology change (sibling vs.
// child) determines whether the two suspensions happen in different parts of the
// fiber tree simultaneously or serially.
it('HANG — LazyA at sibling level + sibling useEffect → conditional LazyB', () => {
  const LazyA = lazy(() => import('./lazy-a'))
  const LazyB = lazy(() => import('./lazy-b'))
  function Sibling() {
    const [show, setShow] = useState(false)
    useEffect(() => { setShow(true) }, [])
    return <>{show && <Suspense fallback={null}><LazyB /></Suspense>}</>
  }
  process.stdout.write('[HANG] BEFORE render\n')
  render(
    <>
      <Suspense fallback={null}><LazyA /></Suspense>
      <Sibling />
    </>,
  )
  // The line below never executes — render() is stuck in flushActQueue's
  // synchronous do-while loop and the test is killed by testTimeout (7 s).
  process.stdout.write('[HANG] AFTER render ← THIS LINE NEVER PRINTS\n')
})

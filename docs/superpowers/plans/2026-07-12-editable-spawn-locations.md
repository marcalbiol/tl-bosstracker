# Editable Spawn Locations Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Allow spawn skulls to be added, removed, restored, and persisted in the active Indomitable or Guest session.

**Architecture:** Reuse the existing `/api/state` local-first queue with a validated `overlay:<region>` record for shared sessions. Guest overlays reuse the same rendering model but stay in localStorage. The current `SPAWN_OVERLAYS` values remain immutable defaults.

**Tech Stack:** Vanilla JavaScript, CSS, Cloudflare Worker, D1, Node test runner.

## Global Constraints

- Keep current timer and map behavior intact.
- Use the existing skull icon and current coordinates as defaults.
- Shared Indomitable edits must be synchronized and audited.
- Guest edits must never call the shared API.
- Add no dependencies.

---

### Task 1: Validate overlay state records

**Files:**
- Modify: `state-schema.js`
- Modify: `state-schema.test.js`

**Interfaces:**
- Produces: `validateStateUpdate({id, kind, region, points})` returning a normalized overlay record.

- [ ] **Step 1: Write failing validation tests**

Add tests that accept `{id:"overlay:laslan",kind:"overlay",region:"laslan",points:[{x:10,y:20}]}` and reject unknown regions, coordinates outside `0..100`, non-finite coordinates, and more than 200 points.

- [ ] **Step 2: Verify RED**

Run: `node --test state-schema.test.js`
Expected: FAIL because overlay records are treated as invalid Elite records.

- [ ] **Step 3: Add the minimal validator**

Before Elite validation, recognize `kind === "overlay"`, verify `id === "overlay:" + region`, validate at most 200 coordinate pairs, and return only `{id, kind:"overlay", region, points}`.

- [ ] **Step 4: Verify GREEN**

Run: `node --test state-schema.test.js`
Expected: all state-schema tests pass.

### Task 2: Add session-aware editable overlays

**Files:**
- Modify: `index.html`
- Modify: `styles.css`
- Modify: `app.js`
- Modify: `app.test.js`

**Interfaces:**
- Consumes: validated `overlay:<region>` records from Task 1.
- Produces: edit toggle, restore control, add/remove pointer interactions, local/session persistence.

- [ ] **Step 1: Write failing application-shell tests**

Assert that the application contains `editSpawnOverlay`, `restoreSpawnOverlay`, `overlay:<region>`, and the audit actions `add-spawn-location`, `remove-spawn-location`, and `restore-spawn-locations`.

- [ ] **Step 2: Verify RED**

Run: `node --test app.test.js`
Expected: FAIL because edit controls and overlay persistence do not exist.

- [ ] **Step 3: Add controls and styles**

Add compact **Edit locations** and **Restore defaults** buttons beside the existing skull toggle. Style editing mode, removable skull hover state, and hide Restore unless editing.

- [ ] **Step 4: Reuse the existing state queue**

Maintain one overlay record per region initialized from `SPAWN_OVERLAYS`. Extend `payloadFor`, `applyStoredState`, `persistLocal`, and `loadSharedState` so shared records use D1/pending sync while Guest records remain local.

- [ ] **Step 5: Add map interactions**

When editing, convert a click inside `mapStage.getBoundingClientRect()` to clamped percentage coordinates and append a point. Clicking a skull removes its indexed point. Disable drag start while editing. Restore copies the region's bundled defaults. Call `persist(record, action)` after each mutation.

- [ ] **Step 6: Verify GREEN**

Run: `npm test`
Expected: all tests pass.

### Task 3: Verify, deploy, and relocate

**Files:**
- Modify: `README.md`

**Interfaces:**
- Produces: deployed Cloudflare application and relocated project directory.

- [ ] **Step 1: Document editable session overlays**

Add one README feature bullet explaining that Indomitable points are shared/audited and Guest points stay in the browser.

- [ ] **Step 2: Verify locally**

Run: `npm test`
Expected: zero failures.

Run: `npx wrangler deploy --dry-run`
Expected: exit code 0 with the D1 and assets bindings listed.

- [ ] **Step 3: Deploy and run browser QA**

Run: `npx wrangler deploy`
Expected: a new Worker version at `https://tl-boss-tracker.mvrk-dev.workers.dev`.

Verify: add/remove/restore in Guest, refresh persistence, switch to Indomitable, shared persistence after refresh, audit row creation, overlay visibility toggle, map dragging outside edit mode, and unchanged timers.

- [ ] **Step 4: Move the finished project safely**

Resolve source and `C:\Users\marca\Desktop\boss-tracker`. Abort if the destination exists or resolves inside the source. Move the directory with PowerShell `Move-Item -LiteralPath` only after tests, deployment, and QA pass. Verify the destination contains `package.json`, `app.js`, and `.git` and the old source no longer exists.

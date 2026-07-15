# Guest Name Dialog Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Prompt newly joined public guests to edit their generated name once and replace the permanent header form with a pencil-triggered dialog for editable profiles.

**Architecture:** Reuse the existing alias form submission logic and profile endpoints inside one native dialog. `joinPublicFromUrl()` opens it only after a successful new join; resume and refresh paths remain unchanged.

**Tech Stack:** Static HTML/CSS, browser JavaScript modules, Node.js 22 test runner with LinkeDOM.

## Global Constraints

- No backend or database changes.
- No new dependencies.
- Preserve the 40-character name limit and existing API normalization.
- Keep the edit control hidden in local-only guest mode.

---

### Task 1: Name dialog behavior

**Files:**
- Modify: `app.dom.test.js`
- Modify: `index.html`
- Modify: `app.js`

**Interfaces:**
- Consumes: existing `PATCH /api/public/guest`, `PATCH /api/me`, `currentUser`, and `sessionMode`.
- Produces: `openNameDialog()` and the DOM controls `editProfileName`, `nameDialog`, `aliasForm`, `aliasInput`, and `cancelAlias`.

- [ ] **Step 1: Write failing DOM tests**

Update the public-join test to assert that `#nameDialog` opens with `Scout`, cancelling closes it without a PATCH, and `#editProfileName` reopens it. Update the public-resume test to assert the dialog stays closed. Update the Discord alias test to open the dialog through the pencil before submitting. Add a local guest assertion that the pencil is hidden.

- [ ] **Step 2: Run the focused tests and verify RED**

Run: `npx --yes --package=node@22 node --test app.dom.test.js`

Expected: failures because `#nameDialog`, `#editProfileName`, and `#cancelAlias` do not exist.

- [ ] **Step 3: Add the shared dialog markup**

Replace the header form with this adjacent edit button:

```html
<span class="profile-name"><strong id="userDisplayName">Guest</strong><button id="editProfileName" class="edit-profile-name" type="button" title="Edit name" aria-label="Edit name" hidden><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/></svg></button></span>
```

Add a native dialog containing the existing form IDs so the current submission path remains reusable:

```html
<dialog id="nameDialog" aria-labelledby="nameDialogTitle">
  <form id="aliasForm">
    <h2 id="nameDialogTitle">Edit name</h2>
    <label class="sr-only" for="aliasInput">Name</label>
    <input id="aliasInput" maxlength="40" autocomplete="nickname" />
    <div class="dialog-actions">
      <button id="cancelAlias" type="button">Cancel</button>
      <button class="dialog-primary" type="submit">Save</button>
    </div>
  </form>
</dialog>
```

- [ ] **Step 4: Implement the minimal dialog flow**

Add `nameDialog`, `editProfileName`, and `cancelAlias` to `elements`; include `nameDialog` in `stopTracker()`. Implement `openNameDialog()` to copy the latest saved value, set guest/Discord copy, and call `showModal()`. Show the pencil only for `shared` and `publicGuest`; call `openNameDialog()` after `await showTracker()` in `joinPublicFromUrl()`. Close the dialog on successful save and on Cancel, leaving failures open.

- [ ] **Step 5: Run the focused tests and verify GREEN**

Run: `npx --yes --package=node@22 node --test app.dom.test.js`

Expected: all DOM tests pass.

### Task 2: Header styling and verification

**Files:**
- Modify: `styles.css`
- Modify: `app.test.js`

**Interfaces:**
- Consumes: markup from Task 1.
- Produces: compact header layout and stable pencil-button dimensions.

- [ ] **Step 1: Write a failing static regression test**

Assert that the old `.alias-form` header layout is absent and that CSS defines `.profile-name` and `.edit-profile-name` with stable button dimensions and a visible focus state.

- [ ] **Step 2: Run the static test and verify RED**

Run: `npx --yes --package=node@22 node --test app.test.js`

Expected: failure because the new selectors are not styled.

- [ ] **Step 3: Add minimal responsive styles**

Make `.profile-name` an inline flex row, keep the existing ellipsis behavior on the strong name, and style `.edit-profile-name` as a 24px square transparent icon button with hover and `:focus-visible` borders. Add a reusable `.sr-only` accessibility rule. Remove the obsolete compact header input/button rules; let the dialog inherit existing form styles.

- [ ] **Step 4: Run full verification**

Run: `npx --yes --package=node@22 node --test`

Expected: all tests pass.

Run: `npx --yes --package=node@22 node node_modules/wrangler/bin/wrangler.js deploy --dry-run`

Expected: Worker packaging succeeds without deployment.

- [ ] **Step 5: Verify the rendered interaction**

Run the local Worker, join a public session, confirm the first-join dialog, Cancel behavior, pencil reopen, Save behavior, Discord pencil behavior, and narrow-header layout. Confirm no console errors and no overlap at desktop and mobile widths.

- [ ] **Step 6: Commit**

```bash
git add app.dom.test.js index.html app.js styles.css app.test.js
git commit -m "Add profile name dialog"
```

# Editable Spawn Locations

## Goal

Let users correct approximate boss spawn icons without changing the existing timer workflows. The current locations remain the initial defaults.

## Interaction

- Keep the existing show/hide skull-overlay control.
- Add an **Edit locations** control beside it.
- While editing, clicking empty map space adds a skull at that location.
- Clicking a skull while editing removes it.
- Map dragging is disabled while editing to prevent accidental points.
- Add **Restore defaults** to restore the bundled locations for the active region.
- Editing is unavailable in the Dungeons tab because it has no map.

## Session ownership

- In the shared Indomitable session, points are stored in D1 through the existing authenticated state API. Every PIN-authorized visitor sees the same points.
- In Guest mode, points are stored only in browser localStorage. Guest actions never call the shared API.
- Points are stored independently for Laslan, Stonegard, Talandre, and Nix. Nix begins with an empty default set.
- Existing bundled points are used when a session has never saved an overlay record for that region.

## Data and validation

The existing state endpoint accepts one additional record kind, `overlay`, with an ID of `overlay:<region>` and an array of `{x, y}` percentage coordinates. The server only accepts known regions, finite coordinates from 0 through 100, and a bounded point count. Unknown fields are removed.

Shared add, remove, and restore actions use the existing actor headers and audit pipeline. Audit entries retain their before and after payloads and use action names `add-spawn-location`, `remove-spawn-location`, and `restore-spawn-locations`.

## Synchronization

Overlay records use the existing local-first pending queue. A shared edit renders immediately, persists locally, and is sent to D1. Normal polling imports remote overlay changes. Guest overlays use the same rendering path but remain local.

## Failure handling

If a shared write fails, the local edit remains in the pending queue and retries with the existing synchronization flow. Invalid remote overlay payloads are rejected by the Worker. Restore defaults is explicit and affects only the active region.

## Testing

- State validation accepts valid overlay records and rejects invalid regions, coordinates, and excessive point counts.
- Default locations remain unchanged.
- Static application tests cover edit controls, session-aware storage, add/remove actions, and audit action names.
- Browser QA verifies adding, removing, restoring, switching Guest/Indomitable, and unchanged timer/map interactions.

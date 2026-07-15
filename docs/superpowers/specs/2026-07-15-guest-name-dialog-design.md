# Guest Name Dialog Design

## Goal

Make profile-name editing unobtrusive while prompting a new public guest to choose a name once, immediately after joining a session.

## Interaction

- Replace the always-visible alias form with a pencil button beside the displayed user name.
- Show the pencil for authenticated Discord users and public guests. Keep it hidden for the local-only guest mode, which has no editable profile.
- The pencil opens one shared name dialog, prefilled with the current in-game alias for Discord users or display name for public guests.
- After a successful new join through a public link, open the same dialog automatically.
- Do not open it when refreshing or resuming an existing public guest session.
- Cancel closes the dialog without an API request, leaving the generated default guest name unchanged.
- Save uses the existing profile endpoint: `PATCH /api/public/guest` for public guests and `PATCH /api/me` for Discord users.

## UI

- Keep the displayed name in its current header position and place a compact pencil icon button directly beside it.
- Give the icon button an accessible name and hover tooltip.
- Use the existing native `dialog`, input, and button styles. The dialog contains a hidden-accessible label, one text input, Cancel, and Save.
- Preserve the existing 40-character limit and current normalization behavior.

## State And Errors

- Opening the dialog always copies the latest saved name into the input, so cancelling cannot leak unsaved edits into the next attempt.
- Disable Save while the existing request is in flight.
- On success, update the header and close the dialog.
- On failure, keep the dialog open and use the existing API error handling.

## Testing

- A newly joined public guest sees the dialog with the generated name.
- Cancelling sends no request and keeps the generated name.
- Refreshing or resuming does not reopen the dialog.
- The pencil opens the dialog for public guests and Discord users, with the correct current value.
- Saving continues to call the correct existing endpoint and updates the header.
- The pencil stays hidden in local-only guest mode.

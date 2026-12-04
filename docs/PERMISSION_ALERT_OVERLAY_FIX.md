# Permission Alert Overlay Fix

## Root cause

The permission alert is rendered by `SyncStatusBar` in the authenticated shell. Its fixed bottom-right container had a high stacking order, and the alert itself used the default pointer-event behavior. The alert remained visible as long as a permission-denied sync status remained, so it could sit over a page control and consume clicks.

## Changes

- Changed the persistent alert into one top-right toast that automatically disappears after 6.5 seconds.
- Added an accessible dismiss button. The toast container passes pointer events through; only the dismiss button accepts clicks.
- Kept permission-denied status on the sync pill and in its detail panel. The toast change does not clear status or alter authorization.
- A single toast state replaces repeated notifications; unchanged permission errors do not stack or repeatedly restart the timer.

## Verification

- `npm run test:role-permissions` — passed, including toast timing, dismiss accessibility, placement, and pointer-event checks.
- `npm run build` — passed. Existing mixed dynamic/static import and large-chunk warnings remain.

### Manual browser verification

Not performed. No browser page was shared for this session; the UI behavior was covered by the existing source-level permission/sync test and production build.

### LAN verification

Excluded from scope; not performed.

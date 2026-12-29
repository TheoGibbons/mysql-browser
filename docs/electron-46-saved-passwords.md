# Plan: saved passwords on Electron 46

Written 2026-12-29. **Status:** the code for release 1 is written and tested locally, but not
released. Release 2 has not started.

## Why

Electron 46 removes the three `safeStorage` methods the app uses to encrypt saved
passwords: `isEncryptionAvailable`, `encryptString` and `decryptString`. They are
already deprecated in Electron 45. The replacements return promises:
`encryptStringAsync` and `decryptStringAsync`.
([Electron's breaking changes](https://github.com/electron/electron/blob/main/docs/breaking-changes.md))

Without the change, the app on Electron 46 could not load the list of saved
connections if any of them has a password, and could not save one that does.

**No migration is needed.** The stored format and the key stay the same.

## Approach

Release the change on Electron 45, which has both sets of methods. Move to
Electron 46 in a later release, so a problem in either is easy to place.

## What was tested

The real app on Windows with throwaway data, started from the build output rather
than installed. "Old" is the 0.1.29 code, "new" is release 1.

| Saved by | Opened by | Result |
|---|---|---|
| old, Electron 33.4.11 | new, Electron 45.8.2 | all checks pass |
| old, Electron 45.8.2 | new, Electron 45.8.2 | all checks pass |
| new, Electron 45.8.2 | new, Electron 46.0.0-beta.7 | all checks pass |
| new, Electron 46.0.0-beta.7 | old, Electron 33.4.11 | passwords open |
| old, Electron 45.8.2 | old, Electron 46.0.0-beta.7 | fails: `isEncryptionAvailable is not a function` |

- The checks cover saving, Preferences, reordering, deleting, groups, export, import
  and unreadable passwords, for all three secrets.
- The old code fails the two unreadable-password checks, so the bug in step 3 was real.
- People can update straight from an old release, and going back to one still works.
- `shouldReEncrypt` was `false` every time, so the app ignores it.

## Release 1: new methods, still on Electron 45

### 1. Update the local install (done)

`node_modules` had Electron 33, whose types lack the new methods.

### 2. `src/main/store.ts`: switch to the new methods (done)

- `encrypt`, `decrypt`, `protect` and `unprotect` become async. Keep the `enc:v1:` prefix.
- Drop the availability checks. `isAsyncEncryptionAvailable()` is always `true` once
  the app is ready; a missing key shows up as a rejected call instead.
- Add an `unprotectAll(list)` helper for the six places that call `.map(unprotect)`:
  `listConnections`, `saveConnection`, `setConnectionDatabase`, `deleteConnection`,
  `arrangeConnections` and `deleteGroup`.

**Behaviour change:** if encryption fails, saving now fails with an error. Today the
password is silently stored as plain text. The connection, Preferences and import
screens already show such errors.

### 3. `src/main/store.ts`: never overwrite a password that could not be read (done)

This bug is in 0.1.29. When a password can't be decrypted, the app treats it as
blank. Saving that connection, or only its Preferences, then writes the blank over
the stored password. An import does it to every connection at once.

It matters more now, because Electron's new method can also fail *temporarily*. The
stored value has to survive so that the next start can read it.

- `saveConnection`: if a secret arrives blank and the stored one can't be decrypted,
  keep the stored value.
- `importConnections`: work on the stored entries as they are, and encrypt only the
  passwords that came from the import file.
- Log a failed decrypt, without the value. Today it leaves no trace.

### 4. `scripts/check-windows.mjs`: cover writing as well as reading (written)

It already saves a password in the latest release, installs the new build over it and
reads the password back. Add, using the new build:

1. Save the connection with a changed preference, restart, and check that the password
   is encrypted on disk and still opens.
2. Damage the stored password while the app is closed. Save the connection's
   Preferences, then import a file, and check that the damaged value is unchanged
   both times.

### 5. Check and release

- Done: `npm run typecheck`, `npm run build`, the checks above, and a connection to a
  real MySQL 8.0 server with a password the new code saved.
- Left to do by hand: add and edit a connection in its dialog, and connect through SSH
  with a saved passphrase.
- Release as 0.1.30 once the Windows CI job passes.

## Release 2: Electron 46

Start when Electron 46 is stable. On 2026-12-29 it was at beta 7. Renovate will not
do this by itself: `renovate.json` makes Electron wait for approval on the Dependency
Dashboard (issue #4).

- Reread the 46.0 breaking changes, in case the list grew after the beta. As of now,
  `safeStorage` is the only listed change that touches this app.
- Electron 46 beta 7 has Node 26; Electron 45 has Node 24. Test MySQL, PostgreSQL and
  SSH connections against real servers, since CI has none.
- The same Windows CI check then covers the update from 45 to 46.

## Side effect for development in WSL

WSL here has no keyring, so the app currently stores passwords as plain text in dev
runs. With the new methods they are stored as `enc:v1:`, but with a fixed key, so they
are still not really protected. An older build run on the same data shows those
passwords as blank. Windows is not affected.

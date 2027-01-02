# Data safety: deletion, token rotation, backups

How JARVIS deletes data everywhere, changes the owner token, and backs up and restores. The scripts are in the repository;
the VM timer, the off-VM copy and the purge of an existing database run only after the owner starts them.

## Deleting data

Local files are the working copy. PostgreSQL, MySQL and MongoDB are optional encrypted mirrors of it.

- Deleting a chat, a memory item or the learning episodes writes a deletion record (id and time, no content) together
  with the deletion. The next sync (every 15 seconds by default) removes the rows from each mirror.
- If a database is down, the record waits on disk, also across restarts, until that database confirms.
- Deleting a memory also clears its text from approval history, batch undo data and learning events.
- "Delete all episodes" first removes their text from the document search, then the episodes, then their titles in the
  approval history. If a step fails, the answer and the audit log (`LEARNING_EPISODES_DELETE_INCOMPLETE`) say which one.
  Repeat the request to finish it. The separate Studio knowledge index drops them at its next re-index, not at once.
- A row that is merely missing locally is never removed by a sync, so losing a local file does not remove chats, memory
  items or episodes from the mirrors.
- PostgreSQL and MySQL also hold a copy of each whole state file. A missing file is restored from it at startup. Otherwise
  the copy follows the local file: a file that is damaged or emptied while JARVIS uses it replaces the copy. Backups cover
  that case.

### A database copy that was not compared

If a SQL database cannot be reached when JARVIS starts, a missing file is not restored and its store starts empty. JARVIS
then does not upload that file while the database holds a different copy, and logs "is not uploaded". To decide:

- **Use the copy in the database:** stop JARVIS, move the local file away, and start JARVIS with the database running.
- **Use the local file:** run `npm run mirror:purge -- --acknowledge-restore`. The next sync replaces the copy.

The record is `jarvis-mirror-hold.json` next to the state files. It disappears by itself when there is no difference.

What a deletion does **not** reach:

- **Older backups.** They keep deleted data until they rotate out: 14 daily backups on the laptop, 14 on the VM and 14
  off the VM. A copy you made yourself (USB disk, `jarvis-backup-*.sqlite`, `before-token-rotation-*`, `mirror-archive/`)
  stays until you delete it. Restoring an old backup brings its data back.
- **Free space inside a database.** PostgreSQL, MySQL and MongoDB release deleted rows, but the old encrypted bytes can
  stay in their files until the space is reused.
- **Project memory made from approved episodes.** "Delete all episodes" removes the episodes, not the project notes that
  were approved from them. Forget those in the memory view.

### Rows left from before (orphan purge)

Mirrors that existed before this version can hold rows for items deleted earlier. Some may be the only copy of something
you want, so nothing removes them automatically.

```sh
npm run mirror:purge                               # dry run: counts and a confirmation code; changes nothing
npm run mirror:purge -- --show                     # also print the decrypted text; check for anything you want to keep
npm run mirror:purge -- --apply --confirm=<code>   # remove exactly the rows the dry run listed
```

Removed rows are first written, still encrypted, to `mirror-archive/` next to the state files. Read one with
`npm run mirror:purge -- --read-archive=<file>`; delete it when you no longer need it.

The tool refuses a kind of data when its local store is missing, empty or unreadable, and when more rows would go than
exist locally (`--allow-majority` permits that one). After any restore it refuses until you have checked the result and
run `npm run mirror:purge -- --acknowledge-restore`.

## Changing the owner token

`JARVIS_OWNER_CONTROL_TOKEN` encrypts all state. Changing it by hand makes the state unreadable. To replace it:

1. Stop JARVIS. Keep the configured databases running; they are converted too.
2. `npm run rotate-owner-token` checks that everything opens. It changes nothing.
3. `npm run rotate-owner-token -- --apply` copies everything encrypted to `before-token-rotation-<time>/`, converts files
   and mirror rows, opens all of them again with the new token, and writes the new token to `.env`. The token is not printed.
4. Start JARVIS and save the new token from `.env` in your password manager. Enrolled devices stay enrolled.

If it is interrupted, run step 3 again. JARVIS refuses to start until the rotation is finished. The new token is saved as
`JARVIS_OWNER_CONTROL_TOKEN_NEXT` before anything is encrypted with it.

The old token no longer signs in or opens the state, but it still opens **backups made before the rotation**. If it
leaked, delete `before-token-rotation-*` and all earlier backups once JARVIS works and a new backup exists. The VM backup
leaves `before-token-rotation-*` out. Any other backup that copies the whole state folder includes it, so delete the copy
before the next one runs.

Do not go back to an older JARVIS build before a rotation is finished: older builds do not know about it and would open
half-converted state.

To undo a rotation: stop JARVIS, copy the files listed in `manifest.json` back to their original paths, delete
`owner-token-rotation.json` if present, and set the old token. Mirror rows then need the token they were converted to, so
prefer finishing the rotation.

On the VM the token lives outside the container; see "Change the owner token" in `deploy/oracle/README.md`.

## Backups

| What | Where | State |
| --- | --- | --- |
| Laptop state and databases | daily task on the laptop, 14 kept | set up by the owner outside this repository |
| VM state | `deploy/oracle/backup/backup.sh` with a systemd timer, 14 kept on the VM | script ready, not installed |
| VM state, off the VM | `deploy/oracle/backup/pull-vm-backup.ps1`, 14 kept | script ready, not scheduled |
| Restore and rollback drill | `deploy/oracle/backup/restore-drill.sh` | tested in CI with one build; not yet run on real data or with an older build |

No backup contains the owner token. Without it a backup cannot be read, so store the token separately.

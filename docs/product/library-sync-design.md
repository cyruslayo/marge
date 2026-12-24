# Library sync: design

Status: decision 1 settled on 22 December 2026 (option A, signing in is enough). Stage 1 (books and place) is built and switched off by default. Stages 2 to 4 are not built.

## What stage 1 does today

- Syncs books, covers, title and author, current page, furthest page and when a book was finished. Notes, bookmarks and shelves stay on the device until stage 2, and the question to the reader says so.
- **Consent.** Nothing is uploaded before the reader says yes, once per account. Another device of theirs with no books of its own joins without asking again. One that has books asks whether to add them.
- **Two accounts on one device.** A book kept with one account is never added to another by itself.
- **Circle hosts' manuscripts never sync.** A draft downloaded from an Author Beta host belongs to the host. A book the reader brought to a circle themselves does sync.
- **Removing a book** takes it off that device only, and the message says so. Library & Storage can put it back. "Remove everywhere" is stage 3.
- **Turning it off** keeps every book on the device and can also delete the synced copy. Other devices then stop syncing and keep their books.
- It needs two switches: `LIBRARY_MASTER_KEY` on the server, and `VITE_LIBRARY_SYNC=1` in the build. See DEPLOY.md.

## The goal

Sign in to Marge anywhere and your shelf is there: books, place, notes, bookmarks, shelves and circles.

The test that matters: upload a book in Safari, add Marge to the home screen, sign in, and carry on reading from the same page without importing anything.

## What the reader sees

1. **Turning it on.** After signing in, one question: "Keep your books with you?" It says what is uploaded, in one sentence, with **Turn on** and **Not now**. Reading without an account keeps working exactly as it does today.
2. **A new device or the installed app.** After signing in there, the whole shelf appears with covers. The book being read downloads by itself. Others download when tapped, and stay on the shelf until the reader opens them.
3. **Everyday use.** Nothing to press. Changes sync when Marge opens, when it returns to the screen, and shortly after an edit. Offline changes wait and go later.
4. **Status.** One line in Library & Storage: "Synced just now", "Waiting for a connection", or a plain problem with a way to fix it.
5. **Removing a book.** Two clear choices: **Remove from this device**, or **Remove everywhere**, which can be undone for 30 days.
6. **Turning it off.** The books on the device stay. The reader chooses whether to delete the synced copy.

**The rule behind all of it: sync never removes or overwrites something the reader made without a way back.**

## Decision 1: who can open the synced books

**Decided: A. Signing in is enough.** The comparison is kept for the record.

| | A. Sign-in is enough (chosen) | B. Only the reader holds the key |
|---|---|---|
| New device | Sign in, and the library appears | Sign in, then also enter a recovery key or scan a code |
| Phone lost | Sign in on a new one | Needs the recovery key. Without it, and with no other device, the synced copy is gone for good |
| Privacy | Encrypted in storage, but Marge holds the keys and could technically open it | Marge cannot open it |
| Promise on the site | Must change to say this honestly | "We can't see your books" stays true |

**Why A.** The simplicity audit (2.7) already concluded that sync should just work after sign-in. B also puts its extra step exactly where the problem is today: moving from Safari to the installed app. Losing a library over a lost key would break the promise never to lose what a reader made. B could be offered later as an option.

With A, encrypted circles need care. **Their keys and notes are never put in library sync**, because that would let Marge read circles it promises it cannot. On a new device the reader opens the circle's invite link again to unlock it, and Marge says so in plain words.

## What syncs

| Data | When two devices differ |
|---|---|
| Book content, images, cover, title, author | Identical by content hash. Edited title, author or cover: latest edit wins |
| Furthest point read | The furthest wins, so spoiler safety never goes backwards |
| Current page | The latest wins. A book that was only opened never beats one that was read |
| Personal highlights and notes | Merged one by one. For the same note, the latest edit wins. Deletions carry over |
| Voice notes | Audio uploads with the note |
| Bookmarks | Combined. Two on the same paragraph become one. Deletions carry over |
| Shelves, and the books on them | Combined. Two shelves with the same name become one. Deletions and removals carry over |
| Links between passages | Combined. Deletions carry over |
| Which circle a book belongs to | The latest wins, including leaving a circle |
| Reading days and time | Kept per device and added up, so nothing is counted twice |
| Imported Kindle and Readwise highlights | Combined, using the existing duplicate check |

**Not synced:** encrypted circles' keys and notes, Readwise tokens, device signing keys, search indexes (rebuilt on each device), per-paragraph reading times, and the sample book.

Notes in ordinary circles keep using circle sync, as now.

## How it works

### On the server

- Tables, always scoped to the signed-in user: `libraries` (one per account, with its wrapped key), `library_items` (one encrypted record per book, place or cover, with a rising sequence number), `library_books` and `library_book_parts` (uploaded files and their checksums) and `library_trash` (files waiting to be erased).
- Routes under `/api/library`, all requiring a session: list changes since a number, push changes, upload a book, download a book, delete the synced library.
- A device says which version its change is based on. The server refuses a change based on an old version and returns the current one, so nothing is overwritten unseen.
- Book files go in R2 under `library/`, with random names. **They must never be readable through `/api/blobs`**, which serves some files to anyone who knows the name. That route has to refuse them, with a test proving it.
- Files are not shared between readers, even when two have the same book, so nobody can learn who else has it.
- Each reader has their own encryption key, itself encrypted by a master key held as a Worker secret, outside the database and its backups. **Losing the master key would make every synced library unreadable**, so it needs its own secure backup before launch.

### On the device

- **Marge does not keep the original EPUB or PDF.** It keeps its own converted copy and the images. Sync uploads those as one compressed package. That is enough to read on another device, but it cannot give the original file back.
- Uploads are limited to 25 MB per request today, so packages upload in 4 MB parts and can resume. The largest book is 200 MB.
- There is no outbox. Each device remembers the last version it shared of every record. A record that differs from that is unsent, and when both sides changed, the three versions are merged. Losing a reply or closing the app halfway cannot lose a change.
- A downloaded book is checked against its checksum before it appears as ready.
- Merging happens on the device, one record at a time.
- **Edit times.** Stage 1 added them for book details. "Latest edit wins" also needs them for bookmarks, shelves and circle links, and circle links sit outside the database. Stage 2 adds those with deletion records, and moves circle links in. On the first sync, records with no edit time are only ever combined: nothing is deleted, and where two differ, the one with a known edit time wins, or else the synced copy, with the other kept so it can be brought back.

### Carrying on from the same page

Added on 24 December 2026, after a reader's page on the web did not reach the installed app.

**What went wrong.** Four separate faults, each reproduced with two simulated devices:

1. The place was only sent when the reader left the page. A phone freezes a page within moments of leaving it, and the sleeping server took 8.4 seconds to answer, so the place often never left.
2. A web page left open on a computer never sent its place at all.
3. Opening a book saved its first page as "where the reader is now". Being the latest, it replaced the real place on every device.
4. Coming back to an app used within the last 15 minutes did not ask for anything new.

**The review.** This was a simulated panel: Claude argued from five points of view. No outside experts took part.

| Round | Raised by | Point | Decision |
|---|---|---|---|
| 1. Causes | Local-first sync | "Latest wins" is only right if the time means *reading*, not *opening* | Nothing is saved until the reader touches the book |
| | Phones and browsers | Work started on leaving cannot be relied on to finish | Send while reading too; on leaving, one small request that may outlive the page |
| | Reader experience | Waiting on a server before opening a book breaks local-first | The device's copy always opens; the wait is at most 1.5 seconds |
| 2. Proposals | Cost | Waking the server on every return would use up its monthly hours | A small relay in the Durable Object that is already in front of the server |
| | Local-first sync | Comparing relay notes with the last synced version makes old notes look new | Compare times only; keep them apart from synced records |
| | Privacy | The relay must keep the promise of an encrypted copy, and not decide who is allowed | Sealed per library; it only trusts a session after `/api/library/changes`, where the server compares the named library with the account |
| 3. Attacks | Local-first sync | Page 1 may already be saved over real places | An untouched book loses to one that was read, which repairs those. Starting a book again still works |
| | Phones and browsers | A clock that runs ahead would win for ever | Times later than now are cut to now |
| | Phones and browsers | Turning the phone after coming back would save an old page as new | The same spot is not saved again until the reader moves |
| | Reader experience | Moving someone who is reading is worse than being behind | An open book gets the "Go there" offer, as before |
| | Privacy | A deleted library must not come back | Deleting it or signing out clears the relay |

**The place relay** (`cloudflare/placeRelay.ts`) answers `POST /api/library/places`. A device sends its changed places and gets back the ones that changed elsewhere. It does this while pages turn (at most every 20 seconds, and in practice every 30), on closing a book, on leaving, on coming back, before opening a book and before finishing a download. The server still gets every place with the next full sync. If the relay cannot answer, the place goes to the server as before.

| Situation | What happens |
|---|---|
| Read on the web, then open the app | The app has the page before the book opens, also when the book is not downloaded yet |
| Computer still open on the desk, phone picked up | At most about half a minute of reading is missing |
| Book only opened on one device | Changes nothing anywhere |
| Read offline on two devices | Both are sent when online; the latest reading wins |
| Same book open on both | The other one is offered the newer page |
| Went back to page 1 to read again | That is kept, and the spoiler shield stays at the furthest page |
| Server asleep, or resting for the month | Places still travel |
| Signed out, or library sync off | Places stay on each device |

Still separate on each device until stage 2: highlights, notes, bookmarks and shelves.

### The existing "Sync My Devices"

It is replaced. It does not carry books, it syncs only when a button is pressed, and it drops notes for books the device does not have: they are skipped, yet marked as received, so adding the book later does not bring them back unless the other device syncs again. Its server route also has no sign-in check.

Anyone who already set it up keeps it until library sync has taken over their data. Then it is hidden.

## What must change besides code

- **The landing page and privacy page** say books stay on the device and are not uploaded. Both need new wording before release. It must be plain: "Your books stay on your device, unless you choose to keep your library with your account. Then we store an encrypted copy. We hold the key so that signing in is all you need, which means we could technically open it." The privacy page's "we cannot see this data" would be true only for readers who leave sync off.
- **Deletion.** There is no way to delete an account or its data today. Sync must ship with "Delete my synced library". Database backups keep 7 days of history, so deleted notes leave the backups after that.
- **Terms.** Readers may only sync books they have the right to store. Books are private to one account and never shared through sync. This is worth a lawyer's look before a public launch.

## Decision 2, for later: how much space

Proposal: a set amount for free accounts and more with Book Club Pro. At the limit, notes and progress keep syncing and only new book uploads pause. For now every reader has 500 MB, and the whole bucket has a limit (see "Staying inside the $5 plan" in DEPLOY.md).

Sync never keeps the server awake. Changes to books go out soon after they are made; the reading place travels through the place relay, which does not start the server (see "Carrying on from the same page"); other devices' other changes are fetched when the reader comes back after 15 minutes or more.

## Building it

Each stage is its own pull request, behind an off-by-default switch, and is tried on staging first.

1. **Books and place.** Server storage, access rules, upload, download, progress. Passes the Safari-to-home-screen test on a real iPhone.
2. **Everything the reader made.** Notes, voice notes, bookmarks, shelves, circle links, imported highlights.
3. **Care.** Remove from this device or everywhere, 30-day restore, delete synced library, space limits, clear problem messages.
4. **Release.** New privacy wording, move people off the old sync, turn it on for everyone.

One small improvement does not need to wait: Marge never asks the browser to protect its storage from automatic clean-up. Asking makes it less likely that a browser clears a reader's books.

## How we will know it is safe

- Random sequences of edits, deletions and offline gaps on several devices always end with the same library on each, and no lost notes. The circle sync tests already work this way.
- One reader can never list, download or guess another's books.
- An encrypted circle's key or note never appears in anything sent to library sync.
- An upload or download cut off halfway resumes, and never shows a broken book.
- Real devices: iPhone Safari to installed app, Android Chrome, and a computer.

## Open questions to settle in stage 1 and 2

- Notes made before signing in carry a per-device reader id. They must be recognised as the reader's own on every device, and one account may have several such ids.
- Whether a circle joined as a guest follows the reader to a new device after signing in, or needs the invite again.
- Settled in stage 1: two accounts used on one device are not mixed (see above).

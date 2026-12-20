# Simplicity audit — December 2026

**The rule:** Marge should be as simple as possible and useful to any reader, whether they read fiction, non-fiction or both. A feature stays if it helps that reader. It goes, or moves out of the way, if it adds a mechanic most readers have to learn but won't use.

**The core:** you read a book. You highlight and leave notes in the margin. Your circle sees each note on the page where it was written, once they reach that page, so nothing gets spoiled.

Nothing here has been removed. Each row has a recommendation; the decision column is yours.

Recommendations: **Keep**, **Simplify** (keep the idea, cut the mechanics or the jargon), **Hide** (keep it, but out of the main screens), **Park** (switch it off for now and keep the code), **Cut**.

---

## 1. Core: keep

| Feature | Where | Recommendation | Decision |
|---|---|---|---|
| Reader (pages, chapters, display settings, search in book) | Reader | Keep | |
| Highlights, margin notes, replies, reactions | Swipe menu → Highlight / Comment | Keep | |
| Reading circles and invite link | Share → Group sheet | Keep. This is the heart of the social side. | |
| Notes stay hidden until you reach the page (spoiler-safe by position) | Built into how notes are shown | Keep, as automatic behaviour (see 2.1) | |
| All notes / Notebook | Shelf tab, book menu | Keep. Non-fiction readers live here. | |
| Import EPUB / PDF / DOCX / Markdown | Shelf | Keep | |
| Define, Copy | Swipe menu | Keep | |

## 2. Simplify: the idea is right, the mechanics are too much

| # | Feature | What's wrong | Recommendation | Decision |
|---|---|---|---|---|
| 2.1 | **Spoiler Shield** ("Shield On" in the bottom bar, the "Zoom for Context" jump prompt, host-jump notices, watermark) | It's the product's promise, but it shows up as a toggle and a vocabulary to learn. Nobody should have to turn spoiler safety on. | Make it invisible and always on. Take "Shield On" out of the bottom bar. Keep one plain prompt for the rare jump ahead: "You're about to see notes from later in the book." | |
| 2.2 | **Pulse** (bottom bar) | The name means nothing to a reader. Inside are three tabs (Club / Lounge / Editorial) that mix circle info, chat, polls and author analytics. | Replace it with **Circle**: who's reading, where they are, and the notes on this chapter. Fold in or drop everything else (sections 3–4). | |
| 2.3 | **Voice memos** as notes | Fine as an alternative to typing, but recording, transcription and a player pill are a lot of UI. | Keep as a mic button inside the note sheet, not a separate top-level action. | |
| 2.4 | **Search** — Recall "smart search" (a 25 MB model download), plus full-text search, search in book and All-notes filters | Four searches, one of them asking for a model download. | One search box on the shelf (books + your notes) and one in the reader. Keyword search only; park smart search. | |
| 2.5 | **Kindle / Readwise import + Companion books** | Useful, especially for non-fiction readers bringing years of highlights. But "Companion books" is another concept on the shelf. | Keep the import, inside the Import menu. Show imported books as normal shelf books with "notes only" on them. | |
| 2.6 | **Share cards** (quote → image) | Nice, but its own sheet with themes and formats. | Keep, under "Share" in the note's menu, with one sensible default theme. | |
| 2.7 | **Personal Sync Vault + recovery key** | Asks a reader to understand encryption keys just to sync their own notes. | Sync should just work after sign-in. Keep the recovery key only if end-to-end encryption is a promise you'll market, and then explain it once, during setup. | |

## 3. Hide: real but niche, so take them off the main path

| # | Feature | Who it's for | Recommendation | Decision |
|---|---|---|---|---|
| 3.1 | **Circle Rhythm** (reading plans, target dates, calendar feed, scheduled live sessions) | Organised book clubs | Hide. A single optional "Finish by…" date in circle settings covers most of it. Park the calendar feed and sessions. | |
| 3.2 | **Link passage** (link one passage to another, even across books) | Power users of non-fiction | Hide under "More". Low cost, but rarely used. | |
| 3.3 | **Read aloud** (speaker icon in the top bar) | Accessibility | Keep, but move it into the Display sheet so the top bar is lighter. | Reversed: back in the top bar, because readers could not find it in Display. |
| 3.4 | **Custom shelves, sort/filter/grid/list** | Big libraries | Keep, and collapse into one "View" menu. | |

## 4. Park or cut: separate products or extra mechanics

| # | Feature | Why it doesn't fit | Recommendation | Decision |
|---|---|---|---|---|
| 4.1 | **Author Beta Circles** (manuscript beta reading: feedback forms, "Beta dossier", draft revision migration, cohort access windows, "Fixed ✓ / Intentional" triage, the no-redistribution pledge) | A different product for a different user (authors, not readers). It's most of the weight in Pulse and in Group settings. | **Park.** It could be a separate mode or app later. | |
| 4.2 | **Living Editions / Commentary Tracks marketplace** (paid tracks via Paystack, Discover marketplace) | Selling other people's annotation layers is a business model, not a reading feature. It adds payments, pricing and moderation. | **Park** until the core has users. | |
| 4.3 | **Live Voice stage / Director's Commentary** (headphones icon: live audio rooms, raise hand, mute all, host page-sync, laser pointer) | Real-time audio events. Heavy to learn, heavy to build, rarely used by a normal circle. | **Park.** Remove the headphones icon from the top bar. | |
| 4.4 | **Chapter Lounge** (per-chapter chat with @mentions) | Duplicates margin notes. Two places to talk splits the conversation, and notes on the page are the better one. | **Cut.** Chat happens in note threads. | |
| 4.5 | **Chapter Polls and Checkpoint cards** (pop-ups at chapter ends) | Interrupt reading, and they're a host mechanic. | **Cut**, or park along with Beta Circles (they share machinery). | |
| 4.6 | **Chapter Pulse analytics** (dwell time, re-reads, "most-annotated passages") | Surveillance-flavoured stats a reader didn't ask for. | Cut the dwell and re-read stats. "Most-annotated passages" could become one line in the Circle view. | |
| 4.7 | **Capture Anywhere** (speak or paste a quote from anywhere, match it to a book, OS share target) | A second note-taking app inside the first one. | **Park.** It's mainly for paper-book readers, which is a different audience. | |
| 4.8 | **From your margins** (scheduled resurfacing of old passages, with quiet hours and snoozes) | A habit or notification product. Schedules, quiet hours and snoozes are pure extra mechanics. | **Park.** If you want it later, a simple "Random passage" button in All notes gives most of the value. | |
| 4.9 | **Discover public clubs** | Needs moderation, reporting and blocking (SafetyActions) to be safe. | **Park** until circles by invite are working well. | |
| 4.10 | **Notifications sheet** | Only matters if the features above stay. | Keep only for replies to your notes and invites. | |
| 4.11 | **Billing / Upgrade / host plans** | Needed only if you charge. The plans exist mostly to gate the features above. | Decide on pricing after the cut. If you charge, one plan. | |

---

## What the app looks like if you accept the recommendations

- **Shelf:** your books, one search, Import, All notes.
- **Reader:** top bar has Back, Search, Bookmark, Share. Bottom bar has Chapters, Display, Circle.
- **Swipe a passage:** Highlight, Note (with a mic), Copy, Define, and "More" (Share image, Link).
- **Circle:** invite, who's here and how far they've got, and the notes on this chapter.

## Suggested order

1. Remove the entry points of section 4 (icons and tabs) without deleting the code. This is quick and reversible, and you can see how it feels.
2. Section 2.1 and 2.2: make the Shield invisible and turn Pulse into Circle.
3. Then decide whether the parked code gets deleted.

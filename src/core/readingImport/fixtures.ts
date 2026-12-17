/**
 * Synthetic fixtures for companion-import parsers. Real Kindle/Readwise
 * exports are not in this repo; these strings encode the documented
 * format assumptions in a form tests can pin and vary.
 */

export const KINDLE_HTML_CONTAINER = `<!doctype html>
<html><head><title>Notebook</title><script>alert("must never appear")</script></head>
<body>
<h1>The Left Hand of Darkness</h1>
<p class="author">by Ursula K. Le Guin</p>
<h2>Chapter 1</h2>
<div class="note">
  <div class="noteHeading">Your Highlight on page 12 | Location 140-143 | Added on Tuesday, January 2, 2024 10:11:12 AM</div>
  <div class="noteText">It is the journey that matters, not the arrival.</div>
</div>
<div class="note">
  <span class="noteHeading">Your Note on Location 200 | Added on Tuesday, January 2, 2024 10:12:00 AM</span>
  <div><div><p class="noteText">Remember this image for the essay.</p></div></div>
</div>
<div class="note">
  <div class="noteHeading">Your Bookmark on page 40 | Location 500 | Added on Tuesday, January 2, 2024 10:13:00 AM</div>
</div>
</body></html>`;

export const KINDLE_HTML_HEADINGS = `<html><body>
<h1>Dune</h1>
<h2 class="byline">by Frank Herbert</h2>
<h2>Chapter One</h2>
<div>Your Highlight on Location 88-90 | Added on Monday, March 4, 2024 9:00:00 AM</div>
<p>I must not fear. Fear is the mind-killer.</p>
<div>Your Highlight on Location 91-93 | Added on Monday, March 4, 2024 9:01:00 AM</div>
<p>Fear is the little-death that brings total obliteration.</p>
<h2>Chapter Two</h2>
<div>Your Bookmark on Location 300 | Added on Monday, March 4, 2024 9:02:00 AM</div>
<p></p>
</body></html>`;

export const KINDLE_CLIPPINGS = `The Left Hand of Darkness (Ursula K. Le Guin)
- Your Highlight on page 12 | Location 140-143 | Added on Tuesday, January 2, 2024 10:11:12 AM

It is the journey that matters,
not the arrival.
==========
The Left Hand of Darkness (Ursula K. Le Guin)
- Your Note on Location 200 | Added on Tuesday, January 2, 2024 10:12:00 AM

A thought about journeys.

A second paragraph mentioning the separator line next.
==========
still the same note, not a new entry.
==========
The Left Hand of Darkness (Ursula K. Le Guin)
- Your Bookmark on page 40 | Location 500 | Added on Tuesday, January 2, 2024 10:13:00 AM

==========
Dune (Frank Herbert)
- Your Highlight on Location 88-90 | Added on Monday, March 4, 2024 9:00:00 AM

I must not fear. Fear is the mind-killer.
==========
`;

export const READWISE_CSV_BOM = `﻿Highlight ID,Book Title,Author,Highlight,Note,Location,Chapter,Color,Highlight Type,Date
101,The Left Hand of Darkness,Ursula K. Le Guin,"It is the journey, she said, that ""matters"" most.","A note with, a comma",140-143,Chapter 1,yellow,highlight,2024-01-02T10:11:12.000Z
102,Dune,Frank Herbert,I must not fear.,"First line of note
second line of note",88-90,Chapter One,blue,highlight,2024-03-04T09:00:00.000Z
103,Dune,Frank Herbert,,Only a note here,91,Chapter One,,note,2024-03-04T09:01:00.000Z
`;

export const READWISE_CSV_SNAKE = `highlight_id,book_title,author,highlight_text,note_text,location,chapter_title,colour,created_at,highlight_type
201,Piranesi,Susanna Clarke,The Beauty of the House is immeasurable,,10-12,Chapter 1,rose,highlight,2024-05-01T08:00:00.000Z
`;

export const READWISE_CSV_STANDARD = `Highlight ID,Book ID,Book Title,Author,Highlight,Note,Location,Chapter,Color,Highlighted at,Last synced at,Amazon Book ID
301,4001,The Waves,Virginia Woolf,"I am made and remade continually.",,Location 12-14,Chapter 1,yellow,2024-01-02T10:11:12.000Z,2024-01-03T09:00:00.000Z,B000FC0SIM
`;

export const READWISE_CSV_NO_UPDATED_AT = `Highlight ID,Book ID,Book Title,Author,Highlight,Location,Amazon Book ID
302,4001,The Waves,Virginia Woolf,"I am made and remade continually.",Location 12-14,B000FC0SIM
`;
import { strToU8, zipSync } from 'fflate';
import type { CanonicalDocument } from '../core/types';
import type { StoredDocumentWithProgress } from '../workers/rpcTypes';
import { mediaClient, storageClient } from '../workers/workerClient';
import { indexDocumentText } from './documentIndex';
import { DEFAULT_GROUP_ID, extractCtsAnchor } from './readerHelpers';

export const SAMPLE_BOOK_ID = 'glass-archipelago';
const SAMPLE_BOOK_TITLE = 'The Glass Archipelago';

/** The marked sample, else one seeded before markers existed; the most recently read wins. */
function findSampleBook(
  documents: StoredDocumentWithProgress[]
): StoredDocumentWithProgress | undefined {
  const recent = [...documents].sort((a, b) => b.progress_updated_at - a.progress_updated_at);
  return (
    recent.find((d) => d.sample_id === SAMPLE_BOOK_ID) ??
    recent.find((d) => d.title === SAMPLE_BOOK_TITLE)
  );
}

export interface SampleBookDeps {
  storage: Pick<typeof storageClient, 'listDocuments' | 'upsertDocument' | 'upsertDocumentMeta'> &
    Partial<Pick<typeof storageClient, 'indexDocumentBlocks'>>;
  media: Pick<typeof mediaClient, 'ingestEpub' | 'readCanonicalDocument'>;
  seed: (doc: CanonicalDocument) => Promise<void>;
}

/** Returns the hash of the one sample book, importing it only when none is on the shelf. */
export async function loadSampleBook(
  { storage, media, seed }: SampleBookDeps = {
    storage: storageClient,
    media: mediaClient,
    seed: seedSampleAnnotations,
  }
): Promise<string> {
  const existing = findSampleBook(await storage.listDocuments());
  if (existing) {
    if (!existing.sample_id) {
      await storage.upsertDocument({ ...existing, sample_id: SAMPLE_BOOK_ID });
    }
    return existing.cts_hash;
  }

  const ingested = await media.ingestEpub(buildSampleBookEpub());
  await storage.upsertDocument({ ...ingested, sample_id: SAMPLE_BOOK_ID });
  await storage.upsertDocumentMeta({
    cts_hash: ingested.cts_hash,
    author: ingested.author ?? null,
    language: ingested.language ?? null,
    cover_asset_id: ingested.cover_asset_id ?? null,
  });
  const canonical = await media.readCanonicalDocument(ingested.opfs_cts_path);
  // Indexed here, not by the backfill: the backfill runs once per page load and may have
  // already started, so a sample added later would not be searchable until reload.
  await indexDocumentText(storage, ingested.cts_hash, canonical);
  await seed(canonical);
  return ingested.cts_hash;
}

export function buildSampleBookEpub(): Uint8Array {
  const containerXml = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>`;

  const contentOpf = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>The Glass Archipelago</dc:title>
    <dc:language>en</dc:language>
    <dc:creator>Marge Specimen Press</dc:creator>
  </metadata>
  <manifest>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch3" href="ch3.xhtml" media-type="application/xhtml+xml"/>
    <item id="tide-chart" href="images/tide-chart.svg" media-type="image/svg+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
    <itemref idref="ch3"/>
  </spine>
</package>`;

  const ch1 = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <body>
    <h1>Chapter I: The Tidal Observatory</h1>
    <p>At low tide the causeway between the two sea-stacks emerged like a spine of wet slate, and every lantern along the harbor wall seemed to lean toward the open water.</p>
    <p>Maren carried the brass astrolabe in her coat pocket, wrapped in oiled linen so the salt spray would not pit the vernier scale before she reached the north pier.</p>
    <p>Nobody in the village spoke of the winter charts anymore, yet every fisherman still knew how to read the double reflection on the horizon when the fog began to lift.</p>
    <p>Inside the observatory dome, the chronometer clicked with a dry, unhurried precision that made the storm outside feel like a rumor from another century.</p>
    <p>She unrolled the vellum ledger across the cedar table and traced the margin notes left by her grandfather three decades earlier in faded iron-gall ink.</p>
    <p>Before midnight, the bell at the breakwater struck twice—a signal that the courier skiff had crossed the outer shoals despite the rising swell.</p>
  </body>
</html>`;

  const ch2 = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
  <body>
    <h1>Chapter II: Letters in the Salt Vault</h1>
    <p>Beneath the lighthouse floor lay a vaulted cellar lined with cedar chests, each sealed with beeswax and stamped with the emblem of the glassmakers guild.</p>
    <p>When Maren lifted the lid of the third chest, she found not navigational lenses but forty-two bound notebooks chronicling every sunken bell in the archipelago.</p>
    <p>The final entry revealed that the meridian beacon had never been extinguished by a storm; the keepers themselves had dismantled the prism to keep the fleet away.</p>
    <p>Tomas arrived at dawn with a thermos of roasted barley tea and sat on the stone steps while she copied the coordinates onto a fresh sheet of drafting paper.</p>
    <p>Together they carried the prism crate up the spiral stair, feeling the old iron treads ring softly under their boots like tuning forks.</p>
    <p>As the first beam swept across the strait, the water turned the color of hammered copper, and the distant bell answered from beneath the waves.</p>
  </body>
</html>`;

  // A typographic specimen: every structure the reader renders appears once.
  const ch3 = `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
  <body>
    <h1>Chapter III: The Printer’s Appendix</h1>
    <p>“You kept the type cases?” Tomas asked, lifting the lid of a shallow oak drawer. “All of them—even after the flood of 1894?”</p>
    <p>“Especially after.” Maren brushed the silt from a row of sorts… then counted them again, 1,207 pieces, none of them quite dry.</p>
    <p>Above the press hung a card in her grandfather’s hand: <span lang="fr" xml:lang="fr">«&nbsp;L’art typographique&nbsp;»</span>, and beneath it, smaller, the words <small>set by hand</small>.<sup><a epub:type="noteref" href="#fn-card">1</a></sup></p>
    <aside epub:type="footnote" id="fn-card">
      <p>The card is dated November 1894, three weeks after the water went down.</p>
    </aside>
    <h2>The composing stick</h2>
    <p>Every line was justified by feel, with slivers of brass slipped between words until nothing rattled.</p>
    <blockquote>
      <p>A page should be so quiet that the reader forgets anyone arranged it.</p>
      <p>When they notice the printer, the printer has spoken too loudly.</p>
      <cite>Ledger of the Glassmakers Guild</cite>
    </blockquote>
    <h3>Order of work</h3>
    <ol>
      <li>Distribute the sorts back to their case.</li>
      <li>Compose the line, then proof it.
        <ul>
          <li>Read it once for sense.</li>
          <li>Read it backwards for spelling.</li>
        </ul>
      </li>
      <li>Lock the forme and pull a first impression.</li>
    </ol>
    <table>
      <thead><tr><th>Face</th><th>Size</th><th>Sorts</th><th>Foundry</th><th>Cabinet</th><th>Condition</th></tr></thead>
      <tbody>
        <tr><td>Roman</td><td>11 pt</td><td>1,207</td><td>Stephenson-Blake</td><td>Lighthouse</td><td>Distributed</td></tr>
        <tr><td>Italic</td><td>11 pt</td><td>388</td><td>Observatory</td><td>Undercroft</td><td>Salt-pitted</td></tr>
      </tbody>
    </table>
    <pre>    high water   04:12
  low water    10:31
    high water   16:47</pre>
    <p>The tide tables are in ink,<br/>the margins are in pencil,<br/>the sea keeps neither promise,<br/>and the bell is never early.</p>
    <hr/>
    <figure>
      <img src="images/tide-chart.svg" alt="Chart of two tides between the sea-stacks"/>
      <figcaption>Fig. 1. The causeway tides, redrawn from the vault notebooks.</figcaption>
    </figure>
    <p>By evening the case was full again, and the first proof lay drying beside the stove.</p>
  </body>
</html>`;

  const tideChart = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="140" viewBox="0 0 320 140">
  <rect width="320" height="140" fill="#fff"/>
  <path d="M10 70 C50 10 90 10 130 70 S210 130 250 70 S295 30 310 45" fill="none" stroke="#7c4a12" stroke-width="3"/>
  <path d="M10 70 H310" stroke="#999" stroke-dasharray="4 4"/>
</svg>`;

  return zipSync({
    mimetype: strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8(containerXml),
    'OEBPS/content.opf': strToU8(contentOpf),
    'OEBPS/ch1.xhtml': strToU8(ch1),
    'OEBPS/ch2.xhtml': strToU8(ch2),
    'OEBPS/ch3.xhtml': strToU8(ch3),
    'OEBPS/images/tide-chart.svg': strToU8(tideChart),
  });
}

function findPhraseAnchor(
  doc: CanonicalDocument,
  chapterIndex: number,
  phrase: string
) {
  const block = doc.blocks.find(
    (b) => b.chapter_index === chapterIndex && b.text.includes(phrase)
  );
  if (!block) return null;
  const start = block.text.indexOf(phrase);
  if (start < 0) return null;
  return extractCtsAnchor(doc, block.block_index, start, start + phrase.length);
}

export async function seedSampleAnnotations(doc: CanonicalDocument): Promise<void> {
  const now = Date.now();

  const anchorClaraCh1 = findPhraseAnchor(
    doc,
    0,
    'wrapped in oiled linen so the salt spray would not pit the vernier scale'
  );
  if (anchorClaraCh1) {
    await storageClient.saveAnnotation({
      id: `sample-${doc.cts_hash.slice(0, 8)}-ch1-clara`,
      doc_hash: doc.cts_hash,
      group_id: DEFAULT_GROUP_ID,
      author_id: 'friend-clara',
      type: 'comment',
      anchor: anchorClaraCh1,
      body_text:
        'Love this tactile detail—the oiled linen around the brass astrolabe sets the whole mood.',
      created_at: now - 3600_000 * 5,
    });
  }

  const anchorMarcusCh1 = findPhraseAnchor(
    doc,
    0,
    'the chronometer clicked with a dry, unhurried precision'
  );
  if (anchorMarcusCh1) {
    await storageClient.saveAnnotation({
      id: `sample-${doc.cts_hash.slice(0, 8)}-ch1-marcus`,
      doc_hash: doc.cts_hash,
      group_id: DEFAULT_GROUP_ID,
      author_id: 'friend-marcus',
      type: 'comment',
      anchor: anchorMarcusCh1,
      body_text:
        'Notice how time inside the dome contrasts with the weather outside. Classic lighthouse motif.',
      created_at: now - 3600_000 * 3,
    });
  }

  const anchorClaraCh2 = findPhraseAnchor(
    doc,
    1,
    'the keepers themselves had dismantled the prism to keep the fleet away'
  );
  if (anchorClaraCh2) {
    await storageClient.saveAnnotation({
      id: `sample-${doc.cts_hash.slice(0, 8)}-ch2-clara-spoiler`,
      doc_hash: doc.cts_hash,
      group_id: DEFAULT_GROUP_ID,
      author_id: 'friend-clara',
      type: 'comment',
      anchor: anchorClaraCh2,
      body_text:
        'Spoiler reaction: The keepers dismantled the prism themselves! That reframes everything from Chapter I.',
      created_at: now - 3600_000,
    });
  }

  // Filled highlights (not threads) make the Spoiler Shield reveal legible in
  // the landing demo: they are hidden until the reader's page reaches them.
  const anchorSkyHighlight = findPhraseAnchor(
    doc,
    0,
    'the double reflection on the horizon'
  );
  if (anchorSkyHighlight) {
    await storageClient.saveAnnotation({
      id: `sample-${doc.cts_hash.slice(0, 8)}-ch1-highlight-sky`,
      doc_hash: doc.cts_hash,
      group_id: DEFAULT_GROUP_ID,
      author_id: 'friend-marcus',
      type: 'highlight',
      highlight_color: 'sky',
      anchor: anchorSkyHighlight,
      created_at: now - 3600_000 * 4,
    });
  }

  const anchorRoseHighlight = findPhraseAnchor(
    doc,
    0,
    'a rumor from another century'
  );
  if (anchorRoseHighlight) {
    await storageClient.saveAnnotation({
      id: `sample-${doc.cts_hash.slice(0, 8)}-ch1-highlight-rose`,
      doc_hash: doc.cts_hash,
      group_id: DEFAULT_GROUP_ID,
      author_id: 'friend-clara',
      type: 'highlight',
      highlight_color: 'rose',
      anchor: anchorRoseHighlight,
      created_at: now - 3600_000 * 2,
    });
  }
}

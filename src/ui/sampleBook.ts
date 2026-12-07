import { strToU8, zipSync } from 'fflate';
import type { CanonicalDocument } from '../core/types';
import { storageClient } from '../workers/workerClient';
import { DEFAULT_GROUP_ID, extractCtsAnchor } from './readerHelpers';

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
  </metadata>
  <manifest>
    <item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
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

  return zipSync({
    mimetype: strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8(containerXml),
    'OEBPS/content.opf': strToU8(contentOpf),
    'OEBPS/ch1.xhtml': strToU8(ch1),
    'OEBPS/ch2.xhtml': strToU8(ch2),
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
}

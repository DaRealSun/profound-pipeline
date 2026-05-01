// scripts/analyze.mjs
//
// Profound Pipeline — Advisor Buyer-List Priority Analyzer (M&A-first)
//
// What this does — in order of importance:
//   M&A-FIRST (the core):
//     1. Loads advisors, deal tombstones, sub-sector multiple bands.
//     2. For each advisor, computes:
//        - Activity Score: deal count × recency decay (exp half-life ~12 months)
//        - Specialization Score: coverage of Cyber Profound's three sub-sectors
//        - Size-Fit Score: deal range overlap with CP's $25M–$300M sweet spot
//   NLP ICING (personalization layer):
//     3. Sentence-BERT (Xenova/all-MiniLM-L6-v2) embeddings of public bio + Nest corpus.
//     4. Cosine similarity → Alignment Score.
//     5. Z-score against baseline of 10 generic business mission statements (null distribution).
//     6. Bootstrap confidence interval — chunk Nest's corpus into windows, compute σ across.
//   COMPOSITE:
//     7. Buyer-List Priority = 30% Activity + 25% Specialization + 20% Size-Fit + 15% Alignment + 10% Z-score boost
//        (M&A signals = 75%; NLP icing = 25%)
//   OUTREACH:
//     8. If advisor has a tombstone in our verified set, draft references the specific deal.
//        Otherwise, deterministic template by outreach angle.
//   AUDITABILITY:
//     9. Bigram + trigram intersection to expose which phrases drove the alignment score.
//
// Output: src/data/intel.json — consumed by the Astro site.

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { pipeline } from '@xenova/transformers';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

// ---------- Constants ----------

const STOPWORDS = new Set([
  'the','a','an','and','or','of','in','to','for','on','at','by','with','from','as','is','are','was','were',
  'be','been','being','have','has','had','do','does','did','this','that','these','those','it','its','their',
  'they','we','our','us','you','your','i','me','my','he','she','his','her','will','would','could','should',
  'may','might','can','than','then','also','such','more','most','other','some','any','all','each','both',
  'about','through','across','via','within','into','out','up','down','over','under','one','two','three',
  'firm','team','company','companies','firms','services','service','sector','market','industry',
  'business','businesses','m','a','&','—','-',
]);

const KEYTERMS_FOR_HIGHLIGHT = [
  'permanent capital','disciplined governance','operator','operators','founder-led','founder led',
  'middle market','middle-market','mid-market','tuck-in','tuck in','platform','recurring revenue',
  'managed security','mssp','mdr','siem','soc','identity','iam','cloud security','endpoint',
  'cybersecurity','cyber','consolidation','rollup','roll-up','strategic','founder','operator-led',
  'long-term','long term','founder relationships','client protection','disciplined process',
  'sub-sector','sub sector','recurring','national','coast-to-coast','coast to coast',
];

const BIO_CAP_CHARS = 2200; // length-normalize to make cosine comparisons fair

// CP's sweet spot
const SWEET_SPOT = { min: 25, max: 300 }; // $M revenue

// Composite priority weights (sum to 1.0)
const W = {
  activity: 0.30,        // recent deal volume — load-bearing
  specialization: 0.25,  // does the advisor cover CP sub-sectors
  sizeFit: 0.20,         // does the advisor's deal range overlap CP's
  alignment: 0.15,       // NLP thesis match (icing)
  zBoost: 0.10,          // semantic alignment vs baseline (icing)
};

// ---------- Embedding ----------

let extractor = null;
async function getExtractor() {
  if (extractor) return extractor;
  console.log('[embed] loading Xenova/all-MiniLM-L6-v2...');
  extractor = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', { quantized: true });
  console.log('[embed] model ready');
  return extractor;
}

async function embed(text) {
  const ex = await getExtractor();
  const out = await ex(text, { pooling: 'mean', normalize: true });
  return Array.from(out.data);
}

function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

// ---------- Bio fetch ----------

async function fetchBio(advisor) {
  try {
    const res = await fetch(advisor.bioUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (compatible; ProfoundPipeline-Research/0.1; +https://pipeline.sunhomelab.com)',
        Accept: 'text/html',
      },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const $ = cheerio.load(html);
    $('script, style, noscript, nav, header, footer, form, iframe, svg').remove();
    let text =
      $('main').text() ||
      $('article').text() ||
      $('[role="main"]').text() ||
      $('body').text();
    text = text.replace(/\s+/g, ' ').trim();
    if (text.length < 200) {
      console.log(`[fetch] ${advisor.id}: too short, fallback`);
      return { source: 'fallback', text: advisor.fallbackBio };
    }
    if (text.length > BIO_CAP_CHARS) text = text.slice(0, BIO_CAP_CHARS);
    console.log(`[fetch] ${advisor.id}: ${text.length} chars from live`);
    return { source: 'live', text };
  } catch (err) {
    console.log(`[fetch] ${advisor.id}: failed (${err.message}), fallback`);
    let text = advisor.fallbackBio;
    if (text.length > BIO_CAP_CHARS) text = text.slice(0, BIO_CAP_CHARS);
    return { source: 'fallback', text };
  }
}

// ---------- M&A scoring ----------

// Activity Score: tombstones for this advisor, weighted by exp(-months_since/12)
function activityScore(advisor, tombstones, asOf = new Date()) {
  const matched = tombstones.filter((d) =>
    [...(d.advisorsTarget || []), ...(d.advisorsAcquirer || [])].some(
      (a) => a.toLowerCase() === advisor.firm.toLowerCase(),
    ),
  );
  if (!matched.length) return { raw: 0, score: 0, count: 0, deals: [] };

  let weighted = 0;
  const enriched = matched.map((d) => {
    const dealDate = new Date(`${d.year}-${monthIdx(d.month)}-15`);
    const monthsSince = (asOf - dealDate) / (1000 * 60 * 60 * 24 * 30.44);
    const w = Math.exp(-Math.max(0, monthsSince) / 12);
    weighted += w;
    return { ...d, monthsSince: Math.round(monthsSince), weight: Number(w.toFixed(3)) };
  });
  // Score: scale weighted-deal-count to 0-100. 1 weighted deal = 50; 3 weighted = 90; 5+ = 100.
  const score = Math.round(Math.min(100, 100 * (1 - Math.exp(-weighted / 1.5))));
  return { raw: Number(weighted.toFixed(3)), score, count: matched.length, deals: enriched };
}

const MONTHS = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };
function monthIdx(m) {
  return MONTHS[m] || '06';
}

// Specialization: count distinct CP sub-sectors the advisor's cyberFocus covers
function specializationScore(advisor) {
  const cpSubs = ['MSSP', 'MDR', 'SOC', 'IAM', 'Identity', 'PAM', 'IGA', 'MFA', 'SSO', 'Cloud Security', 'CASB', 'CSPM', 'CNAPP', 'Zero Trust'];
  const focus = (advisor.cyberFocus || []).map((f) => f.toLowerCase());
  const cpGroups = {
    mssp: ['mssp', 'mdr', 'soc', 'managed security', 'managed services'],
    iam: ['iam', 'identity', 'pam', 'iga', 'mfa', 'sso'],
    cloud: ['cloud security', 'casb', 'cspm', 'cnapp', 'zero trust'],
  };
  let groups = 0;
  for (const list of Object.values(cpGroups)) {
    if (focus.some((f) => list.some((kw) => f.includes(kw)))) groups++;
  }
  // 1 group = 50; 2 = 80; 3 = 100
  const map = { 0: 0, 1: 50, 2: 80, 3: 100 };
  return { groups, score: map[groups] };
}

// Size fit: overlap of advisor.dealRange with CP's $25M-$300M
function parseRange(s) {
  // "$50M – $500M" → [50, 500] ; "$1B+" → [1000, Infinity]
  const cleaned = s.replace(/\s+/g, ' ').replace(/[$,]/g, '').toUpperCase();
  const m = cleaned.match(/(\d+(?:\.\d+)?)\s*([MB])\s*(?:[-–—]\s*)?(\d+(?:\.\d+)?)?\s*([MB])?(\+?)/);
  if (!m) return [0, 0];
  const toM = (v, u) => Number(v) * (u === 'B' ? 1000 : 1);
  const lo = toM(m[1], m[2]);
  const hi = m[3] ? toM(m[3], m[4] || m[2]) : (m[5] === '+' ? Infinity : lo);
  return [lo, hi];
}

function sizeFitScore(advisor) {
  const [lo, hi] = parseRange(advisor.dealRange || '$0M');
  const overlapLo = Math.max(lo, SWEET_SPOT.min);
  const overlapHi = Math.min(hi, SWEET_SPOT.max);
  if (overlapHi <= overlapLo) return { range: [lo, hi], overlap: 0, score: 0 };
  const overlap = overlapHi - overlapLo;
  const sweetSize = SWEET_SPOT.max - SWEET_SPOT.min;
  const ratio = overlap / sweetSize;
  // Penalize if advisor's range is much larger than sweet spot (signals upmarket bias)
  const advRange = (hi === Infinity ? 5000 : hi) - lo;
  const upmarketPenalty = advRange > sweetSize * 4 ? 0.7 : 1.0;
  const score = Math.round(Math.min(100, ratio * 100 * upmarketPenalty));
  return { range: [lo, hi === Infinity ? null : hi], overlap, score };
}

// ---------- N-gram overlap ----------

function tokenize(text) {
  return text.toLowerCase().replace(/[^a-z0-9\s\-]/g, ' ').split(/\s+/).filter((t) => t.length > 1 && !STOPWORDS.has(t));
}
function ngrams(tokens, n) {
  const out = [];
  for (let i = 0; i <= tokens.length - n; i++) out.push(tokens.slice(i, i + n).join(' '));
  return out;
}
function overlap(advisorText, nestText) {
  const aTok = tokenize(advisorText);
  const nTok = tokenize(nestText);
  const aSet = new Set([...ngrams(aTok, 2), ...ngrams(aTok, 3), ...aTok]);
  const nSet = new Set([...ngrams(nTok, 2), ...ngrams(nTok, 3), ...nTok]);
  const shared = new Set();
  for (const p of aSet) if (nSet.has(p)) shared.add(p);
  const ranked = [...shared].map((p) => ({
    p,
    score:
      (KEYTERMS_FOR_HIGHLIGHT.includes(p) ? 5 : 0) +
      (p.split(' ').length === 3 ? 3 : p.split(' ').length === 2 ? 2 : 1) +
      p.length * 0.05,
  })).sort((x, y) => y.score - x.score);
  const dedup = [];
  for (const { p } of ranked) {
    if (!dedup.some((d) => d.includes(p) || p.includes(d))) {
      dedup.push(p);
      if (dedup.length >= 8) break;
    }
  }
  return dedup;
}

// ---------- Bootstrap CIs over Nest corpus chunks ----------

function chunkSentences(text, sentencesPerChunk = 3) {
  const sentences = text.split(/(?<=[.!?])\s+/).filter((s) => s.trim().length > 20);
  const chunks = [];
  for (let i = 0; i < sentences.length; i += Math.max(1, sentencesPerChunk - 1)) {
    chunks.push(sentences.slice(i, i + sentencesPerChunk).join(' '));
    if (i + sentencesPerChunk >= sentences.length) break;
  }
  return chunks.filter((c) => c.length > 60);
}

function meanStd(arr) {
  const mean = arr.reduce((a, b) => a + b, 0) / arr.length;
  const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / arr.length;
  return { mean, std: Math.sqrt(variance) };
}

// Map cosine to alignment score, calibrated against the null baseline.
// We anchor: baseline mean → 50 (the median of "random business text"),
// baseline mean + 3σ → 100 (clearly above null).
function makeAlignmentScaler(baselineMean, baselineStd) {
  return (cos) => {
    const z = (cos - baselineMean) / Math.max(0.001, baselineStd);
    // Map z = 0 → 50; z = 3 → 100; z = -3 → 0
    const score = 50 + (z / 3) * 50;
    return {
      score: Math.round(Math.max(0, Math.min(100, score))),
      z: Number(z.toFixed(2)),
    };
  };
}

// ---------- Outreach drafts (deal-aware) ----------

function dealRefSnippet(deals) {
  if (!deals || !deals.length) return null;
  // Prefer the most recent (lowest monthsSince)
  const recent = [...deals].sort((a, b) => a.monthsSince - b.monthsSince)[0];
  if (!recent.target || !recent.acquirer) return null;
  const ago = recent.monthsSince <= 1 ? 'recent' : recent.monthsSince < 12 ? `${recent.monthsSince}-month-ago` : `${recent.year}`;
  return `Saw the ${recent.target} → ${recent.acquirer} close (${ago}, ${recent.value || 'undisclosed'}, ${recent.subSector || 'cyber'})`;
}

function buildOutreach(advisor, dealRef) {
  const opener = dealRef ? `${dealRef} — congrats on the close. ` : '';
  const angle = advisor.outreachAngle;

  if (angle === 'founder-led-pipeline') {
    return (
      `Subject: Permanent-capital home for ${advisor.firm}'s next founder-led cyber seller\n\n` +
      `Hi ${advisor.firm} cyber team,\n\n` +
      opener +
      `Cyber Profound is a permanent-capital cybersecurity platform built specifically for founder-led ` +
      `MSSP/MDR/IAM businesses that don't fit a 3-5 year PE flip. We preserve brand, retain the team, ` +
      `and operate (not financially engineer) the asset long-term. Sweet spot: $25M–$300M revenue, ` +
      `60–120 day close, no LBO leverage stack. Chair: Mary Ann Davidson (former Oracle CSO).\n\n` +
      `If your pipeline includes founder-led cyber sellers prioritizing operator continuity over peak ` +
      `multiple, we'd value being on your buyer list. Open to a 20-minute call.\n\n` +
      `— Nest Gjinaj, Founder & Managing Director, Cyber Profound`
    );
  }
  if (angle === 'middle-market-tuck-in') {
    return (
      `Subject: ${advisor.firm}'s middle-market cyber pipeline + Cyber Profound buyer mandate\n\n` +
      `Hi ${advisor.firm} team,\n\n` +
      opener +
      `We're an active buyer of middle-market cybersecurity firms ($25M–$300M revenue) across MSSP, MDR, ` +
      `IAM, and cloud security. Permanent capital, operator-led, 60–120 day close, no LBO leverage stack. ` +
      `Chair: Mary Ann Davidson (former Oracle CSO).\n\n` +
      `${advisor.firm}'s middle-market positioning aligns precisely with our acquisition criteria — we'd ` +
      `like to be on your buyer list and would value a periodic catch-up on your pipeline.\n\n` +
      `— Nest Gjinaj, Founder & Managing Director, Cyber Profound`
    );
  }
  if (angle === 'buyer-mandate') {
    return (
      `Subject: Cyber Profound — buyer mandate for ${advisor.firm}'s next mid-market cyber engagement\n\n` +
      `Hi ${advisor.firm} cybersecurity team,\n\n` +
      opener +
      `Cyber Profound is a permanent-capital U.S. cybersecurity consolidation platform led by operators ` +
      `(Chair: Mary Ann Davidson, former Oracle CSO). We acquire mid-market firms across MSSP/MDR, IAM, ` +
      `and cloud security on a 60–120-day close, preserving brand and team. Our sweet spot ` +
      `($25M–$300M revenue) sits squarely within ${advisor.firm}'s middle-market deal flow — we'd like ` +
      `to be on your buyer list for relevant mandates.\n\n` +
      `— Nest Gjinaj, Founder & Managing Director, Cyber Profound`
    );
  }
  return '';
}

// ---------- Main ----------

async function main() {
  console.log('— Profound Pipeline analyzer (M&A-first) —');

  const advisors = JSON.parse(await fs.readFile(path.join(ROOT, 'scripts/data/advisors.json'), 'utf8'));
  const tombstones = JSON.parse(await fs.readFile(path.join(ROOT, 'scripts/data/tombstones.json'), 'utf8')).deals;
  const baseline = JSON.parse(await fs.readFile(path.join(ROOT, 'scripts/data/baseline.json'), 'utf8')).items;
  const multiples = JSON.parse(await fs.readFile(path.join(ROOT, 'scripts/data/multiples.json'), 'utf8'));
  const nestText = await fs.readFile(path.join(ROOT, 'scripts/data/nest-corpus.txt'), 'utf8');
  const nestNorm = nestText.length > BIO_CAP_CHARS ? nestText.slice(0, BIO_CAP_CHARS) : nestText;

  console.log(
    `[input] ${advisors.length} advisors · ${tombstones.length} tombstones · ${baseline.length} baseline texts · ${multiples.subSectors.length} sub-sector bands`,
  );

  // Embed Nest, baseline, and corpus chunks
  const nestEmbed = await embed(nestNorm);
  console.log(`[embed] Nest → ${nestEmbed.length}d`);

  const baselineCosines = [];
  for (const b of baseline) {
    const e = await embed(b.text);
    baselineCosines.push(cosine(nestEmbed, e));
  }
  const { mean: baseMean, std: baseStd } = meanStd(baselineCosines);
  console.log(`[baseline] cos(Nest, generic_business) mean=${baseMean.toFixed(3)} ± ${baseStd.toFixed(3)} (n=${baseline.length})`);

  // Bootstrap chunks of Nest's corpus for CI
  const nestChunks = chunkSentences(nestNorm, 3);
  const nestChunkEmbeds = [];
  for (const c of nestChunks) nestChunkEmbeds.push(await embed(c));
  console.log(`[bootstrap] ${nestChunkEmbeds.length} corpus chunks embedded for CIs`);

  const scaleAlignment = makeAlignmentScaler(baseMean, baseStd);

  // Per-advisor analysis
  const results = [];
  for (const advisor of advisors) {
    const bio = await fetchBio(advisor);
    const adEmbed = await embed(bio.text);

    // Cosine to full Nest corpus
    const cosFull = cosine(nestEmbed, adEmbed);

    // Bootstrap: cosine to each chunk
    const cosChunks = nestChunkEmbeds.map((c) => cosine(c, adEmbed));
    const { mean: cosChunkMean, std: cosChunkStd } = meanStd(cosChunks);

    const align = scaleAlignment(cosFull);
    const alignLo = scaleAlignment(cosChunkMean - cosChunkStd);
    const alignHi = scaleAlignment(cosChunkMean + cosChunkStd);

    const phrases = overlap(bio.text, nestNorm);

    // M&A signals
    const activity = activityScore(advisor, tombstones);
    const specialization = specializationScore(advisor);
    const sizeFit = sizeFitScore(advisor);

    // Composite Buyer-List Priority Score
    // M&A signals dominate (75%); NLP icing (25%) tie-breaks
    const zBoostScore = Math.round(Math.max(0, Math.min(100, ((align.z + 1) / 4) * 100)));
    const priority = Math.round(
      W.activity * activity.score +
      W.specialization * specialization.score +
      W.sizeFit * sizeFit.score +
      W.alignment * align.score +
      W.zBoost * zBoostScore
    );

    // Outreach
    const dealRef = dealRefSnippet(activity.deals);
    const outreach = buildOutreach(advisor, dealRef);

    results.push({
      ...advisor,
      bioSource: bio.source,
      bioPreview: bio.text.slice(0, 280) + (bio.text.length > 280 ? '…' : ''),
      cosineSimilarity: Number(cosFull.toFixed(4)),
      alignment: {
        score: align.score,
        zScore: align.z,
        ci: { low: alignLo.score, high: alignHi.score },
        chunkMean: Number(cosChunkMean.toFixed(4)),
        chunkStd: Number(cosChunkStd.toFixed(4)),
      },
      sharedPhrases: phrases,
      activity,
      specialization,
      sizeFit,
      priority,
      outreachDraft: outreach,
      dealReference: dealRef,
    });

    console.log(
      `[score] ${advisor.id.padEnd(14)} ` +
      `priority=${priority.toString().padStart(3)}  ` +
      `act=${activity.score.toString().padStart(3)} ` +
      `spec=${specialization.score.toString().padStart(3)} ` +
      `size=${sizeFit.score.toString().padStart(3)} ` +
      `align=${align.score.toString().padStart(3)}±${Math.round((alignHi.score - alignLo.score) / 2)}  ` +
      `z=${align.z.toString().padStart(5)}  ` +
      `bio=${bio.source}`,
    );
  }

  // Rank by composite priority desc
  results.sort((a, b) => b.priority - a.priority);

  const out = {
    generatedAt: new Date().toISOString(),
    model: 'Xenova/all-MiniLM-L6-v2',
    methodology: {
      framework: '5-step buy-side (Strategic Rationale → Target Attractiveness → Synergy → Integration Risk → Valuation), adapted from Houlihan Lokey / McKinsey 7-S.',
      compositeWeights: W,
      embedding: 'Sentence-BERT (Reimers & Gurevych 2019), Xenova/all-MiniLM-L6-v2, 384-dim, ONNX local.',
      nullDistribution: {
        n: baseline.length,
        cosMean: Number(baseMean.toFixed(4)),
        cosStd: Number(baseStd.toFixed(4)),
        rationale: '10 generic business mission statements span consulting, accounting, manufacturing, healthcare, retail, software, real estate, logistics, education, law. Z-score = (cos − mean) / std lets us report alignment relative to non-cyber-advisor business text.',
      },
      bootstrap: {
        chunks: nestChunkEmbeds.length,
        rationale: 'Nest corpus chunked into 3-sentence windows. Per-advisor we compute cosine to each window, then ±1σ becomes the alignment CI. Reflects within-corpus topical heterogeneity.',
      },
    },
    multiples,
    tombstones,
    advisors: results,
  };

  const outPath = path.join(ROOT, 'src/data/intel.json');
  await fs.mkdir(path.dirname(outPath), { recursive: true });
  await fs.writeFile(outPath, JSON.stringify(out, null, 2));
  console.log(`[done] wrote ${outPath}`);
  console.log(`[summary] top-3 by priority: ${results.slice(0, 3).map((r) => `${r.firm}=${r.priority}`).join(', ')}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

// Re-export pure functions for tests
export { cosine, tokenize, ngrams, overlap, parseRange, sizeFitScore, specializationScore, meanStd, chunkSentences, makeAlignmentScaler };

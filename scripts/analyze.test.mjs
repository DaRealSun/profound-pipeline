import { describe, it, expect } from 'vitest';
import {
  cosine,
  tokenize,
  ngrams,
  overlap,
  parseRange,
  sizeFitScore,
  specializationScore,
  meanStd,
  chunkSentences,
  makeAlignmentScaler,
} from './analyze.mjs';

describe('cosine', () => {
  it('returns 1 for identical normalized vectors', () => {
    const a = [1, 0, 0];
    const b = [1, 0, 0];
    expect(cosine(a, b)).toBeCloseTo(1, 6);
  });

  it('returns 0 for orthogonal vectors', () => {
    const a = [1, 0, 0];
    const b = [0, 1, 0];
    expect(cosine(a, b)).toBeCloseTo(0, 6);
  });

  it('returns -1 for opposing unit vectors', () => {
    const a = [1, 0, 0];
    const b = [-1, 0, 0];
    expect(cosine(a, b)).toBeCloseTo(-1, 6);
  });

  it('handles real-world 384-dim normalized embeddings symmetrically', () => {
    const a = Array.from({ length: 384 }, (_, i) => Math.sin(i));
    const b = Array.from({ length: 384 }, (_, i) => Math.cos(i));
    expect(cosine(a, b)).toBeCloseTo(cosine(b, a), 10);
  });
});

describe('tokenize', () => {
  it('lowercases, strips punctuation, removes stopwords', () => {
    const out = tokenize('The Permanent Capital Approach!');
    expect(out).toContain('permanent');
    expect(out).toContain('capital');
    expect(out).toContain('approach');
    expect(out).not.toContain('the');
  });

  it('drops single-character tokens', () => {
    const out = tokenize('a b cyber c security');
    expect(out).toEqual(['cyber', 'security']);
  });
});

describe('ngrams', () => {
  it('produces correct bigrams', () => {
    expect(ngrams(['a', 'b', 'c'], 2)).toEqual(['a b', 'b c']);
  });

  it('produces correct trigrams', () => {
    expect(ngrams(['a', 'b', 'c', 'd'], 3)).toEqual(['a b c', 'b c d']);
  });

  it('returns empty array when n exceeds token count', () => {
    expect(ngrams(['a', 'b'], 5)).toEqual([]);
  });
});

describe('overlap (audit highlights)', () => {
  it('finds shared phrases between two texts', () => {
    const advisor = 'permanent capital and operator led ownership';
    const nest = 'permanent capital disciplined governance operator';
    const shared = overlap(advisor, nest);
    expect(shared.some((p) => p.includes('permanent'))).toBe(true);
    expect(shared.some((p) => p.includes('operator'))).toBe(true);
  });

  it('returns empty when no overlap', () => {
    expect(overlap('apples bananas', 'spaceships rockets')).toEqual([]);
  });

  it('caps output at 8 phrases', () => {
    const a = 'one two three four five six seven eight nine ten eleven twelve';
    const b = 'one two three four five six seven eight nine ten eleven twelve';
    expect(overlap(a, b).length).toBeLessThanOrEqual(8);
  });
});

describe('parseRange', () => {
  it('parses "$50M – $500M" to [50, 500]', () => {
    expect(parseRange('$50M – $500M')).toEqual([50, 500]);
  });

  it('parses "$1B+" to [1000, Infinity]', () => {
    expect(parseRange('$1B+')).toEqual([1000, Infinity]);
  });

  it('parses single-value range to identical lo/hi', () => {
    expect(parseRange('$100M')).toEqual([100, 100]);
  });

  it('handles mixed units: $500M – $2B', () => {
    expect(parseRange('$500M – $2B')).toEqual([500, 2000]);
  });
});

describe('sizeFitScore', () => {
  it('scores 100 for advisor exactly matching $25–300M sweet spot', () => {
    const r = sizeFitScore({ dealRange: '$25M – $300M' });
    expect(r.score).toBe(100);
  });

  it('scores 0 for fully outside (e.g., $1B+)', () => {
    const r = sizeFitScore({ dealRange: '$1B+' });
    expect(r.score).toBe(0);
  });

  it('penalizes upmarket-biased ranges (e.g., $50–2000M)', () => {
    const noPenalty = sizeFitScore({ dealRange: '$50M – $300M' });
    const withPenalty = sizeFitScore({ dealRange: '$50M – $2B' });
    expect(withPenalty.score).toBeLessThan(noPenalty.score);
  });
});

describe('specializationScore', () => {
  it('scores 100 for advisor covering all three CP groups', () => {
    const r = specializationScore({ cyberFocus: ['MSSP', 'Identity', 'Cloud Security'] });
    expect(r.groups).toBe(3);
    expect(r.score).toBe(100);
  });

  it('scores 80 for two groups', () => {
    const r = specializationScore({ cyberFocus: ['MSSP', 'Identity'] });
    expect(r.groups).toBe(2);
    expect(r.score).toBe(80);
  });

  it('scores 50 for one group', () => {
    const r = specializationScore({ cyberFocus: ['MSSP'] });
    expect(r.groups).toBe(1);
    expect(r.score).toBe(50);
  });

  it('scores 0 for none', () => {
    const r = specializationScore({ cyberFocus: ['Quantum'] });
    expect(r.groups).toBe(0);
    expect(r.score).toBe(0);
  });
});

describe('meanStd', () => {
  it('returns correct mean and std for a known sample', () => {
    const { mean, std } = meanStd([2, 4, 4, 4, 5, 5, 7, 9]);
    expect(mean).toBe(5);
    expect(std).toBeCloseTo(2, 5); // population std, not sample
  });

  it('returns 0 std for constant inputs', () => {
    const { mean, std } = meanStd([3, 3, 3, 3]);
    expect(mean).toBe(3);
    expect(std).toBe(0);
  });
});

describe('chunkSentences', () => {
  it('splits a paragraph into 3-sentence chunks', () => {
    const text = 'Sentence one is here, fairly long. Sentence two also lives here, with content. Third sentence completes the trio with depth. Fourth sentence is here adding to the four. Fifth sentence is also here for the test bench.';
    const chunks = chunkSentences(text, 3);
    expect(chunks.length).toBeGreaterThan(0);
    expect(chunks[0]).toContain('Sentence one');
  });

  it('drops too-short fragments', () => {
    const chunks = chunkSentences('hi.', 3);
    expect(chunks).toEqual([]);
  });
});

describe('makeAlignmentScaler', () => {
  it('maps z=0 to score 50', () => {
    const scale = makeAlignmentScaler(0.5, 0.1);
    const r = scale(0.5); // exactly at mean
    expect(r.z).toBe(0);
    expect(r.score).toBe(50);
  });

  it('maps z=3 to score 100', () => {
    const scale = makeAlignmentScaler(0.5, 0.1);
    const r = scale(0.8); // 3 stddev above mean
    expect(r.z).toBe(3);
    expect(r.score).toBe(100);
  });

  it('clamps to [0, 100] for extreme z', () => {
    const scale = makeAlignmentScaler(0.5, 0.1);
    expect(scale(2.0).score).toBe(100);
    expect(scale(-2.0).score).toBe(0);
  });
});

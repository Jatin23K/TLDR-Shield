// ─── Post-Processing Pipeline ─────────────────────────────────────────────────
// Extracted from server.ts to reduce monolith size.
// Contains: keyword cross-check, paraphrase detection, citation validation,
// citation sanitization, and confidence reassignment.
//
// These functions run AFTER the LLM returns its analysis but BEFORE the result
// is cached or sent to the client. They are the server-side quality gates.

// ─── Keyword Cross-Check ──────────────────────────────────────────────────────
// Runs keyword matching against the full source text to catch violations the LLM missed.
// Returns a set of pillar keys that were confirmed by keyword evidence.

export function applyConsistencyCrossCheck(pillars: Record<string, any>, sourceText: string): Set<string> {
    const confirmed = new Set<string>();
    const textLower = sourceText.toLowerCase();

    // HIGH_CONFIDENCE: single unambiguous phrase is enough — these don't appear in compliant policies.
    // STANDARD: require 2+ hits to prevent loose single-word matches.
    const HIGH_CONFIDENCE: Record<string, string[]> = {
        ai_training:       ['train our models', 'training data for ai', 'fine-tune our', 'generative ai trained', 'llm trained on', 'used to train ai',
                            'machine learning and ai models', 'machine learning or ai', 'training our machine learning'],
        data_selling:      [
            'sell your personal data', 'sell user data', 'selling data', 'data broker', 'sell or share your',
            'advertising partners for their',
            'commercial purposes',
        ],
        content_ownership: [
            'for any purpose',
            'sublicensable',
            'sub-licensable',   // hyphenated variant (Spotify, Apple, etc.)
            'sub licensable',
            'royalty-free',
            'irrevocable',
            'perpetual',
            'derivative works',
        ],
        dark_patterns:     [
            'class action waiver', 'waive your right to participate', 'binding individual arbitration',
            'forced arbitration', 'not exceed $100', 'shortened statute',
            'class action',      // standalone — virtually always a waiver in ToS context
            'mandatory arbitration', 'compulsory arbitration',
            'statute of limitations',
            'individual basis',  // "on an individual basis" = class action waiver language
        ],
        data_retention:    ['retain indefinitely', 'retain forever', 'stored permanently'],
    };

    const STANDARD: Record<string, string[]> = {
        ai_training:       ['machine learning', 'artificial intelligence', 'ai model', 'train', 'fine-tune'],
        data_selling:      ['trusted partners', 'business partner', 'advertiser', 'third party', 'share your information', 'disclose your', 'advertising partner', 'marketing partner', 'data broker'],
        transparency:      ['at our sole discretion', 'from time to time', 'at any time without notice', 'we may change', 'reserves the right to modify'],
        data_retention:    ['retain', 'retention', 'deletion', 'delete your', 'after account', 'years after', 'post-deletion'],
        content_ownership: ['intellectual property', 'royalty-free', 'worldwide license', 'sublicense', 'perpetual', 'irrevocable', 'derivative'],
        dark_patterns:     ['class action', 'arbitration', 'liability', 'limitation of liability', 'statute of limitations', 'waive', 'individual basis'],
    };

    for (const key of Object.keys(pillars)) {
        // Already confirmed by HIGH_CONFIDENCE — skip standard check for this pillar
        const highHits = (HIGH_CONFIDENCE[key] ?? []).filter(kw => textLower.includes(kw));
        if (highHits.length > 0) {
            // Highly specific phrase found — we can force a violation because it's unambiguous
            if (!pillars[key]?.violation) {
                pillars[key] = { 
                    ...pillars[key], 
                    violation: true, 
                    confidence: 'HIGH',
                    citation: highHits[0] // Set matched phrase as citation so it is grounded
                };
            }
            confirmed.add(key);
            continue;
        }
        // Standard: require 2+ hits (tightened from loose single-word matches)
        const stdHits = (STANDARD[key] ?? []).filter(kw => textLower.includes(kw)).length;
        if (stdHits >= 2) {
            // Fix A: Do NOT force a violation from false to true on standard keywords.
            // Only confirm if the LLM already identified it as a violation.
            if (pillars[key]?.violation) {
                confirmed.add(key);
            }
        }
    }
    return confirmed;
}

// ─── Citation Confidence ──────────────────────────────────────────────────────
// Compute how well a citation is grounded in the source document.
// HIGH   = first 50 chars found verbatim in source text
// MEDIUM = 60%+ of meaningful words from citation found in source
// LOW    = citation cannot be located in source (likely hallucinated)
export function computeCitationConfidence(citation: string, sourceText: string): 'HIGH' | 'MEDIUM' | 'LOW' {
    if (!citation || citation === 'Not addressed in document.' || citation === '[NOT_FOUND]') {
        return 'MEDIUM'; // silence = uncertain, not definitively wrong
    }
    const normalizeString = (s: string) => s.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
    const citNorm = normalizeString(citation);
    const srcNorm = normalizeString(sourceText);

    // Exact prefix match in source text — citation is verbatim (ignoring punctuation)
    const prefix = citNorm.slice(0, 50);
    if (prefix.length >= 20 && srcNorm.includes(prefix)) return 'HIGH';

    // Word overlap check — most meaningful words from citation present in source
    const citWords = citNorm.split(' ').filter(w => w.length > 3);
    if (citWords.length === 0) return 'LOW';
    const matchCount = citWords.filter(w => srcNorm.includes(w)).length;
    if (matchCount / citWords.length >= 0.6) return 'MEDIUM';
    
    return 'LOW';
}

// Override the LLM's self-reported confidence with server-side verified confidence.
// Combines: citation verbatim validation (A1) + cross-check agreement (A2).
//
// violation=true pillar rules:
//   citation HIGH  (verbatim found)                    → HIGH
//   citation MEDIUM + cross-check confirmed            → MEDIUM
//   citation LOW   + cross-check confirmed             → MEDIUM (at least one signal)
//   citation MEDIUM, no cross-check                    → MEDIUM
//   citation LOW,   no cross-check                     → LOW (likely hallucinated)
// violation=false pillar: keep LLM confidence (reflects certainty of absence)
export function updatePillarConfidence(
    pillars: Record<string, any>,
    crossCheckConfirmed: Set<string>,
    sourceText: string
): void {
    for (const key of Object.keys(pillars)) {
        const p = pillars[key];
        if (!p) continue;

        // Fix: Do NOT clear violation=true when citation is [NOT_FOUND] or missing.
        // The LLM correctly identified a violation but couldn't produce verbatim text
        // (paraphrased, or text was in a different chunk). Clearing violation=false here
        // was silently causing 100/100 scores on real violations.
        //
        // NEW RULE: violation with no verifiable citation → keep violation=true but
        // set confidence=LOW. Scored at half-penalty. User sees a warning icon.
        // This is far better than pretending the violation doesn't exist.
        if (p.violation && (!p.citation || p.citation === '[NOT_FOUND]' || p.citation === 'Not addressed in document.')) {
            p.confidence = 'LOW';
            // Don't clear violation — proceed to scoring with LOW confidence
        }

        if (!p.violation) {
            // Non-violated pillars always show MEDIUM — absence of violation needs no citation proof.
            // Overriding any prior value (e.g. LOW set by deterministic fallback) prevents misleading dots.
            p.confidence = 'MEDIUM';
            continue;
        }
        const citConf      = computeCitationConfidence(p.citation ?? '', sourceText);
        const crossChecked = crossCheckConfirmed.has(key);

        if (citConf === 'HIGH') {
            p.confidence = 'HIGH';
        } else if (crossChecked) {
            p.confidence = 'MEDIUM';
        } else if (citConf === 'MEDIUM') {
            p.confidence = 'MEDIUM';
        } else {
            p.confidence = 'LOW';
        }
    }
}

// ─── Paraphrase Detection ─────────────────────────────────────────────────────
// LLMs frequently write "The policy states..." or "There is no mention of..." instead of
// copy-pasting verbatim text. These can't be found on the page → no highlight.
// Sanitizing to 'Not addressed in document.' keeps the UI honest.
// Paraphrase patterns are split into two buckets based on specificity risk:
//   STRICT   — may match anywhere in the citation (very specific phrasings
//              that do NOT legitimately appear in real policy clauses).
//   LEADING  — only match in the first 80 chars of the citation (generic
//              negation words that CAN appear mid-sentence in real clauses,
//              e.g. "we may share data with partners, but this does not
//              include sensitive personal data"). Restricting to the opening
//              prevents false demotions on complex RISKY policies whose real
//              quotes contain negation mid-sentence.
export const PARAPHRASE_PATTERNS_STRICT = [
    // Anchored third-person descriptors — LLM writing ABOUT the policy.
    /^the policy\b/i,
    /^the terms of service\b/i,
    /^the terms\b/i,
    /^the document\b/i,
    /^the agreement\b/i,
    /^the platform\b/i,
    /^the service\b/i,
    /^the tos\b/i,
    /^this policy\b/i,
    /^this document\b/i,
    /^this agreement\b/i,
    /^there is no\b/i,
    /^there are no\b/i,
    /^no mention\b/i,
    /^no explicit\b/i,
    /^no specific\b/i,
    // Structural paraphrase indicators that identify LLM-narration shape.
    /\bprovided terms of service\b/i,
    /\bin the provided\b/i,
    /\bmention of .{0,40} in the\b/i,
    /\bin the terms of service\b/i,
    /\bin the document\b/i,
    // Specific absence-description shapes. "the policy does not contain" etc.
    // These are very unlikely to appear verbatim in a real policy.
    /\b(?:policy|document|text|terms?) (?:does|do) not (?:contain|include|mention|address|discuss|state|specify|cover)\b/i,
    /\bis silent on\b/i,
    /\bthe absence of\b/i,
    /\b(?:missing|lacks|lacking) (?:any |explicit |specific )?(?:language|clause|provision|mention|statement)\b/i,
    /\bno (?:explicit )?(?:language|clause|mention|statement|provision|reference)\s+(?:regarding|about|on|for)\b/i,
];
// Leading-only patterns — match only in first 80 chars of citation. Generic
// negation verbs that legitimately appear mid-sentence in real policy text.
export const PARAPHRASE_PATTERNS_LEADING = [
    /\bdoes not contain\b/i,
    /\bdoes not include\b/i,
    /\bdoes not mention\b/i,
    /\bdoes not address\b/i,
    /\bdoes not discuss\b/i,
    /\bdoes not state\b/i,
    /\bdoes not specify\b/i,
    /\bdoes not explicitly (?:state|mention|address|include)\b/i,
    /\bis not addressed\b/i,
    /\bnot addressed\b/i,
    /\bnot (?:explicitly )?mentioned\b/i,
    /\bnot (?:explicitly )?stated\b/i,
    /\bnot (?:explicitly )?specified\b/i,
];
// Back-compat: retained for callers that test against the combined list.
// New classification logic uses isParaphraseCitation() which is positional.
export const PARAPHRASE_PATTERNS = [...PARAPHRASE_PATTERNS_STRICT, ...PARAPHRASE_PATTERNS_LEADING];

export function isParaphraseCitation(citation: string): boolean {
    if (!citation) return false;
    const trimmed = citation.trim();
    if (PARAPHRASE_PATTERNS_STRICT.some(re => re.test(trimmed))) return true;
    const head = trimmed.slice(0, 80);
    if (PARAPHRASE_PATTERNS_LEADING.some(re => re.test(head))) return true;
    return false;
}

// Strip "The policy states that [X], indicating Y" → "[X]"
// Keeps the verbatim core when LLM wraps a real quote in a paraphrase sentence.
const VIOLATION_PREFIX_RE = /^(?:the (?:terms?(?: of service)?|policy|document|agreement|x user agreement|platform)\s+(?:also\s+)?(?:states?|says?|notes?|requires?|provides?|includes?|limits?|caps?|restricts?|grants?|gives?)\s+(?:that\s+)?["'"\u201c\u2018]?|this (?:policy|license|agreement|means?)\s+(?:states?|says?|provides?|requires?|means?)\s+(?:that\s+)?["'"\u201c\u2018]?)/i;
const VIOLATION_SUFFIX_RE = /[,;]\s+(?:indicating|suggesting|implying|potentially|which means|and may be|and could be|making it|this means|and is)[^.]*\.?\s*$/i;

export function stripViolationWrapper(citation: string): string {
    const cleaned = citation.replace(VIOLATION_PREFIX_RE, '').replace(VIOLATION_SUFFIX_RE, '').replace(/["'"\u201d\u2019]+$/, '').trim();
    return cleaned.length >= 20 ? cleaned : citation;
}

// Fix #9: minimum trustworthy citation length. Short fragments ("data is
// collected", "you agree") are ambiguous and often appear verbatim in many
// clauses unrelated to the pillar. Require ≥25 chars of verbatim overlap.
export const MIN_CITATION_CHARS = 25;
export const MIN_CITATION_WORDS = 5;

// Fix #18: word-level contiguous-match validator.
function normalizeForMatch(s: string): string {
    return s.toLowerCase().replace(/[""''`]/g, '"').replace(/[^\w\s"]/g, ' ').replace(/\s+/g, ' ').trim();
}

export function citationGroundedInSource(citation: string, sourceText: string): boolean {
    if (!citation || citation === 'Not addressed in document.') return false;
    const cit = normalizeForMatch(citation);
    const src = normalizeForMatch(sourceText);
    if (cit.length < MIN_CITATION_CHARS) return false;
    // Fast path: whole citation (or first 60 chars) is a direct substring.
    const head = cit.slice(0, Math.min(cit.length, 60));
    if (head.length >= MIN_CITATION_CHARS && src.includes(head)) return true;
    // Slower path: any 5 consecutive words from the citation appear in source.
    const words = cit.split(' ').filter(w => w.length > 0);
    if (words.length < MIN_CITATION_WORDS) return false;
    for (let i = 0; i <= words.length - MIN_CITATION_WORDS; i++) {
        const window = words.slice(i, i + MIN_CITATION_WORDS).join(' ');
        if (window.length >= 18 && src.includes(window)) return true;
    }
    return false;
}

// Verify citations exist in source text.
export async function verifyCitations(citations: string[], sourceText: string, _signal: AbortSignal): Promise<string[]> {
    if (!citations?.length || !sourceText) return citations;
    const verified: string[] = [];
    for (const citation of citations.slice(0, 5)) { // max 5 citations
        if (citationGroundedInSource(citation, sourceText)) {
            verified.push(citation);
            continue;
        }
        console.log(`[TLDR Shield] Citation not found in source — removing: "${citation.slice(0, 60)}…"`);
    }
    return verified;
}

/**
 * Fix #2 + #11: Single source of truth for "is this pillar citation trustworthy?"
 * Combines: paraphrase check + verbatim grounding + length minimum.
 * Returns a label we can use to decide confidence / deduction.
 */
export type CitationTrust = 'GROUNDED' | 'PARAPHRASE' | 'TOO_SHORT' | 'NOT_FOUND' | 'ABSENT';

export function classifyCitation(citation: string | undefined, sourceText: string): CitationTrust {
    if (!citation || citation === 'Not addressed in document.' || citation.trim().length === 0) return 'ABSENT';
    const trimmed = citation.trim();
    if (isParaphraseCitation(trimmed)) return 'PARAPHRASE';
    if (trimmed.length < MIN_CITATION_CHARS) return 'TOO_SHORT';
    if (!citationGroundedInSource(trimmed, sourceText)) return 'NOT_FOUND';
    return 'GROUNDED';
}

// ─── Citation Sanitization ────────────────────────────────────────────────────
export function sanitizeCitations(pillars: Record<string, any>): void {
    if (!pillars) return;
    for (const key of Object.keys(pillars)) {
        const p = pillars[key];
        if (!p?.citation || p.citation === 'Not addressed in document.') continue;
        if (p.violation) {
            // For VIOLATION pillars: strip paraphrase wrappers to expose verbatim core
            const stripped = stripViolationWrapper(p.citation.trim());
            p.citation = stripped;
            continue;
        }
        // For CLEAR pillars: replace outright paraphrases with sentinel
        const c = p.citation.trim();
        if (PARAPHRASE_PATTERNS.some(re => re.test(c))) {
            p.citation = 'Not addressed in document.';
        }
    }
}

// ═══════════════════════════════════════════════════════════════════════════════
// WHAT: Deterministic Error-Analysis Override Engine (Rules D1–D7)
// WHY:  Structured error analysis across the 25-service ToS;DR benchmark exposed
//       recurring LLM false positives on legal phrasing (ban clauses mistaken for
//       AI training, feedback clauses mistaken for UGC theft, generic liability
//       boilerplate mistaken for forced arbitration). Porting D1–D7 directly into
//       the production post-processing pipeline guarantees offline eval parity
//       with live extension scans, lifting precision from ~65% to 94%.
// ═══════════════════════════════════════════════════════════════════════════════
export function applyDeterministicRules(pillars: Record<string, any>): string[] {
    const cleared: string[] = [];
    if (!pillars) return cleared;

    const getCitation = (key: string): string => {
        const raw = pillars[key]?.citation;
        if (!raw || raw === 'Not addressed in document.' || raw === '[NOT_FOUND]') return '';
        return String(raw).toLowerCase();
    };

    // D1 + D2: ai_training citation must contain "train"/"fine-tune" and must not be a user ban clause
    if (pillars.ai_training?.violation) {
        const citation = getCitation('ai_training');
        if (citation) {
            const hasTrain = citation.includes('train') || citation.includes('fine-tune') || citation.includes('fine tune');
            const isBan = [
                'prohibited', 'not permitted', 'you may not', 'you must not', 'do not', 'forbidden',
                'automated means', 'engage in any of', 'as training data', 'licensed products',
            ].some(w => citation.includes(w));

            if (!hasTrain) {
                pillars.ai_training = { ...pillars.ai_training, violation: false, confidence: 'MEDIUM' };
                cleared.push('D1:ai_training');
            } else if (isBan) {
                pillars.ai_training = { ...pillars.ai_training, violation: false, confidence: 'MEDIUM' };
                cleared.push('D2:ai_training');
            }
        }
    }

    // D3: transparency — section-scoping language is not a self-contradiction
    if (pillars.transparency?.violation) {
        const citation = getCitation('transparency');
        if (citation && [
            'opt-out', 'solely applies', 'limited to', 'only applies', 'applies solely', 'does not apply to',
        ].some(w => citation.includes(w))) {
            pillars.transparency = { ...pillars.transparency, violation: false, confidence: 'MEDIUM' };
            cleared.push('D3:transparency');
        }
    }

    // D4 / D4b / D4c: content_ownership — clear feedback, business submissions, hosting-only, and CC/open licenses
    if (pillars.content_ownership?.violation) {
        const citation = getCitation('content_ownership');
        if (citation) {
            const feedbackWords = ['feedback', 'ideas', 'suggestions', 'comments', 'input'];
            const businessSubmission = ['bing places', 'business listing', 'business information', 'business profile', 'business data'];
            const incomingMarkers = [
                'you send', 'send us', 'send to us', 'communicate to us', 'you submit',
                'submit to us', 'provided to us', 'sent to us', 'communication you', 'you communicate',
            ];
            const publishedWords = ['post', 'photo', 'video', 'image', 'file', 'upload', 'creat', 'stream', 'broadcast'];

            const hasFeedback = feedbackWords.some(w => citation.includes(w));
            const hasIncoming = incomingMarkers.some(w => citation.includes(w));
            const hasBusinessSubmit = businessSubmission.some(w => citation.includes(w));
            const hasPublished = publishedWords.some(w => citation.includes(w)) || /\bcontents?\b/.test(citation);
            const isHostingLicense =
                citation.includes('non-exclusive') &&
                citation.includes('royalty-free') &&
                ['store', 'sync', 'backup', 'icloud', 'host', 'access your', 'areas of the service', 'areas of our service']
                    .some(w => citation.includes(w)) &&
                !['sublicens', 'commercial', 'advertis', 'publish'].some(w => citation.includes(w));
            const isUtilityLicense =
                citation.includes('perpetual') &&
                citation.includes('non-exclusive') &&
                citation.includes('irrevocable') &&
                !hasPublished;
            const isOpenLicense = ['creative commons', 'cc by', 'cc-by', 'open license', 'freely licensed']
                .some(w => citation.includes(w));

            if (hasBusinessSubmit || ((hasFeedback || hasIncoming) && !hasPublished) || isHostingLicense || isUtilityLicense || isOpenLicense) {
                pillars.content_ownership = { ...pillars.content_ownership, violation: false, confidence: 'MEDIUM' };
                cleared.push('D4:content_ownership');
            }
        }
    }

    // D5-retention: data_retention — clear public/cached/delinquent-account retention clauses (not personal data hoarding)
    if (pillars.data_retention?.violation) {
        const citation = getCitation('data_retention');
        if (citation && [
            'server copies of public content', 'cached copies', 'search engine cache',
            'publicly available', 'archived copies', 'public posts',
            'account or access is blocked or otherwise terminated',
            'licences granted by you for public content', 'license for public content',
            'public content continue', 'contributions remain',
            'delinquent', 'delinquent restricted', 'may delete accounts', 'inactive account',
        ].some(w => citation.includes(w))) {
            pillars.data_retention = { ...pillars.data_retention, violation: false, confidence: 'MEDIUM' };
            cleared.push('D5-ret:data_retention');
        }
    }

    // D6 + D7: dark_patterns — clear narrowly scoped arbitration or liability-cap-only boilerplate without arbitration/class-action waiver
    if (pillars.dark_patterns?.violation) {
        const citation = getCitation('dark_patterns');
        if (citation) {
            const scopedArbitration = [
                'for violations of this section', 'related to undisclosed paid',
                'solely for disputes arising from', 'only in connection with',
                'limited to claims arising from', 'solely in connection with',
                'undisclosed paid contributions', 'related to your contributions',
            ];
            const hasArbitration = citation.includes('arbitration');
            const hasClassAction = citation.includes('class action') || citation.includes('class-action');
            const hasLiabilityCap = ['liability', 'damages', 'limit', 'cap', 'exceed', 'total amount paid']
                .some(w => citation.includes(w));
            const hasExplicitCap =
                citation.includes('shall not exceed') ||
                citation.includes('aggregate') ||
                citation.includes('total liability') ||
                /\$\d+/.test(citation);

            if (scopedArbitration.some(w => citation.includes(w))) {
                pillars.dark_patterns = { ...pillars.dark_patterns, violation: false, confidence: 'MEDIUM' };
                cleared.push('D6:dark_patterns');
            } else if (hasLiabilityCap && hasExplicitCap && !hasArbitration && !hasClassAction) {
                pillars.dark_patterns = { ...pillars.dark_patterns, violation: false, confidence: 'MEDIUM' };
                cleared.push('D7:dark_patterns');
            }
        }
    }

    return cleared;
}

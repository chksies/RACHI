/**
 * Step 1 of the pipeline: is this email job mail, and what kind? Pure rules over the phrase
 * lists in templates.ts. No AI, so every decision can be explained by a phrase and a number.
 */
import { splitSender } from "./parsers/index.js";
import {
  ACCOUNT_CHORE_SUBJECT,
  ATS_DOMAINS,
  CONFIRMATION,
  INTERVIEW,
  NOREPLY_SENDER,
  REJECTION,
  SPAM_PROMO,
  SPAM_UNSUBSCRIBE,
  STATUS,
  SUBJECT_TEMPLATES,
  type PhraseSet,
} from "./templates.js";
import type { EmailKind, RawEmail } from "./types.js";

/** The verdict for one email: what kind it is, and how strongly the evidence points there. */
export interface Classification {
  kind: EmailKind;
  /** Evidence strength after boosts and spam penalties. Only useful for comparing and debugging. */
  score: number;
}

/** The kinds that are scored against phrase lists; "noise" is simply what's left over. */
type Scored = Exclude<EmailKind, "noise">;

// Which phrase list decides each kind.
const PHRASES: Record<Scored, PhraseSet> = {
  rejection: REJECTION,
  confirmation: CONFIRMATION,
  interview: INTERVIEW,
  status: STATUS,
};

/** Below this, a lone weak mention ("interview" in a newsletter) is not job mail. */
const MIN_SCORE = 2;

/** True if the sender's address belongs to a known applicant-tracking system (Lever, Workday...). */
export function isFromAts(from: string): boolean {
  const lower = from.toLowerCase();
  return ATS_DOMAINS.some((d) => lower.includes(d));
}

/**
 * Score one phrase list against an email. A strong phrase is worth 6 in the subject and 3 in the
 * body; a weak one 2 and 1. `strong` counts how many strong phrases hit, which classify() uses
 * to let a decisive rejection phrase win outright.
 */
function score(set: PhraseSet, subject: string, body: string): { score: number; strong: number } {
  let total = 0;
  let strong = 0;
  for (const p of set.strong) {
    if (subject.includes(p)) total += 6; // subject hit counts double
    if (body.includes(p)) total += 3;
    if (subject.includes(p) || body.includes(p)) strong++;
  }
  for (const p of set.weak) {
    if (subject.includes(p)) total += 2;
    if (body.includes(p)) total += 1;
  }
  return { score: total, strong };
}

/**
 * How promotional the email looks. "Unsubscribe" costs 2 but is deliberately not a hard
 * rejection: real application mail from IBM, Dayforce and Wellfound carries that footer.
 */
function spamPenalty(subject: string, body: string): number {
  let penalty = SPAM_UNSUBSCRIBE.test(body) ? 2 : 0;
  for (const re of SPAM_PROMO) if (re.test(subject) || re.test(body)) penalty += 2;
  return penalty;
}

/**
 * Rule-based and explainable:
 * 1. a decisive rejection phrase always wins (rejection letters often say "thank you for applying");
 * 2. otherwise the highest-scoring kind wins;
 * 3. spam signals subtract, no-reply senders add a little, ATS senders are job mail by definition.
 */
export function classify(email: Pick<RawEmail, "from" | "subject" | "body">): Classification {
  const subject = email.subject.toLowerCase();
  const body = email.body.toLowerCase();
  const fromAts = isFromAts(email.from);

  // Security codes, verify-your-email and so on arrive from the same ATS but aren't application events.
  if (ACCOUNT_CHORE_SUBJECT.test(subject)) return { kind: "noise", score: 0 };

  // Score every kind against the email.
  const scores = Object.fromEntries(
    (Object.entries(PHRASES) as [Scored, PhraseSet][]).map(([kind, set]) => [kind, score(set, subject, body)]),
  ) as Record<Scored, { score: number; strong: number }>;

  // The highest-scoring kind wins...
  let best: Classification = { kind: "noise", score: 0 };
  for (const kind of Object.keys(scores) as Scored[]) {
    if (scores[kind].score > best.score) best = { kind, score: scores[kind].score };
  }
  // ...except that one decisive rejection phrase always wins. Rejection letters often open with
  // "thank you for applying", which would otherwise score as a confirmation.
  if (scores.rejection.strong > 0) best = { kind: "rejection", score: scores.rejection.score };

  if (best.kind !== "noise") {
    // Adjust the winner's score with evidence from outside the phrases. A subject that matches a
    // known template is the strongest evidence; an ATS sender and a no-reply address add a little.
    // No-reply only ever helps: plenty of real rejections come from a person's address.
    const templated = SUBJECT_TEMPLATES.some((t) => t.re.test(email.subject));
    const sender = splitSender(email.from);
    const positive = (NOREPLY_SENDER.test(sender.local) ? 1 : 0) + (fromAts ? 2 : 0) + (templated ? 4 : 0);
    const net = best.score + positive - spamPenalty(subject, body);
    // Too weak after penalties (a newsletter that happens to say "interview") means not job mail.
    if (net < MIN_SCORE && !fromAts) return { kind: "noise", score: 0 };
    best = { kind: best.kind, score: net };
  }

  // Mail from a known ATS is job-related by definition, even if no phrase matched.
  if (best.kind === "noise" && fromAts) return { kind: "status", score: 1 };
  return best;
}

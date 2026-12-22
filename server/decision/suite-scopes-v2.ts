// Track 3, v2 extension: 84 harder scope-selection cases (16 dev, 68 held-out), each offering 7-9 scopes with 3-5
// episodes. Cases draw their candidates from a few synthetic project stores, the way many questions hit one
// real scope store; dev and held-out never share a store. Labelling rule is the one in suite-scopes.ts.
import { seededShuffle } from "./suite-util.js";
import { FLEET, LEDGER, type Card } from "./suite-scopes-v2-worlds-dev.js";
import { CLINIC, COURSES, FORGE, GAME, INSIGHT, SHOP } from "./suite-scopes-v2-worlds-heldout.js";
import type { JaggednessSlice, ScopeCandidate, ScopeCategory, ScopeSelectCase } from "./types.js";

const SLICE: Record<string, JaggednessSlice> = {
  L: "literal_reading", M: "math_counting", D: "date_time", I: "indirection",
  A: "adversarial_surface", C: "contradictory_signals",
};

/** [difficulty, slices, question, truth slugs, other offered slugs, rationale, other defensible truth sets] */
type Row = [difficulty: "m" | "h", slices: string, q: string, truth: string, others: string, why: string, accept?: string[]];

const list = (s: string) => s.split(" ").filter(Boolean);
const ids = (slugs: string) => list(slugs).map((s) => `scope:${s}`).sort();

function toScope([card, ...messages]: Card): ScopeCandidate {
  const [slug, title, status, day, summary] = card.split("|") as [string, string, ScopeCandidate["status"], string, string];
  return {
    id: `scope:${slug}`, title, status, summary,
    episodes: messages.map((m, k) => ({
      episode_id: `ep-${k + 1}`,
      role: m.startsWith("u: ") ? ("user" as const) : ("assistant" as const),
      content: m.startsWith("t: ") ? `Tool output: ${m.slice(3)}` : m.slice(3),
      ts: `${day}T${String(9 + k).padStart(2, "0")}:00:00Z`,
    })),
  };
}

const SHORT: Record<ScopeCategory, string> = {
  single_scope: "single", multi_scope: "multi", none_relevant: "none", lexically_misleading: "lexical", authority_conflict: "authority",
};

/** Ids run in authoring order within each category. */
const used = new Map<ScopeCategory, number>();

function build(category: ScopeCategory, split: "dev" | "heldout", world: Card[], rows: Row[]): ScopeSelectCase[] {
  return rows.map(([difficulty, slices, question, truth, others, why, accept]) => {
    const n = (used.get(category) ?? 0) + 1;
    used.set(category, n);
    const id = `sc2-${SHORT[category]}-${String(n).padStart(2, "0")}`;
    const cards = list(`${truth} ${others}`).map((slug) => {
      const card = world.find(([head]) => head.startsWith(`${slug}|`));
      if (!card) throw new Error(`${id}: no scope ${slug} in its store`);
      return card;
    });
    return {
      id, suite_version: "v2", split, category, difficulty: difficulty === "m" ? "medium" : "hard",
      jaggedness_slices: [...slices].map((k) => SLICE[k]!), question,
      // Shuffled by case id, so position says nothing about relevance.
      scopes: seededShuffle(cards.map(toScope), id),
      ground_truth: ids(truth), ...(accept ? { ambiguous: true, acceptable_sets: accept.map(ids) } : {}), rationale: why,
    };
  });
}

// ---------------------------------------------------------------------------------------------
// dev: invoicing product
// ---------------------------------------------------------------------------------------------
const ledger = [
  ...build("multi_scope", "dev", LEDGER, [
    ["h", "I", "A partner's large ERP upload keeps dying partway through. What is rejecting it, and will anyone on our side be woken when that happens?",
      "import-bulk quota-gate alerting", "api-keys webhooks-out meter-usage throttle-brainstorm pdf-render",
      "The failing import, the bucket that rejects it and the paging rules each hold one part."],
    ["h", "C", "Security review asks: what identifies a caller, for both people and machines, and which of that identifying data can end up in our logs?",
      "auth-sessions api-keys log-fields", "quota-gate trace-pipeline retention webhooks-out throttle-brainstorm",
      "Browser sign-in, integration credentials and logging rules are three separate records."],
    ["m", "M", "If a Team customer issues 2,600 documents in a month, which of those are billable events and what would the overage come to?",
      "meter-usage plan-pricing", "dunning retention quota-gate tax-rounding import-bulk pdf-render",
      "The counting rule and the tier allowance with its per-document price must be combined."],
  ]),
  ...build("none_relevant", "dev", LEDGER, [
    ["h", "A", "How many times do we retry a PDF render that fails, and with what backoff?",
      "", "pdf-render render-lib dunning webhooks-out import-bulk alerting trace-pipeline",
      "Retries with backoff appear for cards and callbacks, and rendering has a time budget, but no render retry policy exists."],
  ]),
  ...build("lexically_misleading", "dev", LEDGER, [
    ["h", "A", "Our callbacks to customers carry a signature. When a partner swaps their credential, how long does the previous one keep working?",
      "api-keys", "webhooks-out auth-sessions quota-gate log-fields retention meter-usage",
      "The overlap window for rotating integration keys answers it; callbacks and sessions only share words."],
  ]),
  ...build("authority_conflict", "dev", LEDGER, [
    ["h", "C", "What do we currently limit API traffic by, and is anything about that still unsettled?",
      "quota-gate import-bulk", "throttle-brainstorm api-keys alerting auth-sessions plan-pricing webhooks-out",
      "The live bucket plus the import blocker against it matter; the old address-based idea was dropped."],
    ["h", "L", "Why did we turn down limiting callers by their network address?",
      "throttle-brainstorm", "quota-gate api-keys import-bulk auth-sessions log-fields alerting",
      "A historical question, so the archived discussion that rejected the idea is the source."],
  ]),
  ...build("single_scope", "dev", LEDGER, [
    ["m", "D", "A customer closed their account last spring. Can their old invoices still be produced for an auditor?",
      "retention", "dunning pdf-render log-fields meter-usage tax-rounding auth-sessions",
      "The retention decision covers closed accounts."],
  ]),
];

// ---------------------------------------------------------------------------------------------
// dev: sensor fleet
// ---------------------------------------------------------------------------------------------
const fleet = [
  ...build("multi_scope", "dev", FLEET, [
    ["h", "IC", "Why are the northern units going flat, what change is meant to fix it, and how would that change safely reach them?",
      "battery-drain radio-join ota-rollout", "sleep-budget enclosure gateway-fleet ota-delta uplink-format anomaly-rules",
      "Diagnosis, the proposed backoff and the staged delivery process live apart."],
    ["h", "I", "Suppose a freshly pushed image bricks a sensor. What stops it spreading, and what gets that one sensor back?",
      "ota-rollout boot-fallback", "image-signing ota-delta provisioning battery-drain installer-app support-sla",
      "Ring halting limits spread and the dual-slot revert recovers the unit."],
  ]),
  ...build("none_relevant", "dev", FLEET, [
    ["h", "A", "What retry and backoff settings does the installer app use when a site sync fails?",
      "", "installer-app radio-join gateway-fleet ota-rollout boot-fallback anomaly-rules uplink-format",
      "The app says it syncs later, and backoff is discussed for radio joins only; nothing states the app's retry settings."],
    ["h", "L", "How often is the factory signing token tested or rotated?",
      "", "image-signing provisioning boot-fallback ota-rollout support-sla uplink-format enclosure",
      "Signing custody and device keys are recorded, but no schedule for testing or rotating the token."],
  ]),
  ...build("lexically_misleading", "dev", FLEET, [
    ["h", "A", "Water is getting into some boxes. Which sites are affected and what are we trying?",
      "enclosure", "anomaly-rules ml-forecast battery-drain gateway-fleet installer-app support-sla",
      "The housing record answers it; soil moisture and irrigation are a different kind of water."],
    ["h", "A", "How long can a unit's data survive if the link to the server is down overnight?",
      "gateway-fleet", "sleep-budget battery-drain radio-join timeseries-store uplink-format installer-app",
      "The gateway buffer duration answers it; unit life and storage retention are other durations."],
  ]),
  ...build("authority_conflict", "dev", FLEET, [
    ["h", "LD", "Early on someone wanted readable text messages from the sensors. What was the case against it?",
      "json-telemetry", "uplink-format sleep-budget timeseries-store radio-join provisioning anomaly-rules",
      "The archived proposal records why it was rejected.", ["json-telemetry uplink-format"]],
  ]),
  ...build("single_scope", "dev", FLEET, [
    ["m", "M", "How far back can we still pull individual readings, as opposed to hourly figures?",
      "timeseries-store", "uplink-format anomaly-rules ml-forecast json-telemetry gateway-fleet support-sla",
      "The storage decision states the raw window."],
  ]),
];

// ---------------------------------------------------------------------------------------------
// held-out: clinic booking
// ---------------------------------------------------------------------------------------------
const clinic = [
  ...build("multi_scope", "heldout", CLINIC, [
    ["h", "I", "Patients can end up in a time the doctor had already reserved elsewhere. Why, given that we hold times during booking?",
      "calendar-sync slot-locking", "waitlist timezones status-incident search-practitioner payments-deposit cancel-policy",
      "The hold only guards our own bookings, while the polling gap explains the external clash."],
    ["h", "C", "An inspector wants to know who is allowed to see a patient's notes and whether we can hand over who actually did.",
      "record-access audit-trail", "data-residency video-visits sms-reminders onboarding-clinic legacy-booking status-incident",
      "The permission rule and the state of the access export are separate records."],
    ["h", "I", "A patient cancels a paid-for hour-long visit twelve hours ahead. What happens to their money and what rule allows that?",
      "payments-deposit cancel-policy", "waitlist insurance-check no-show slot-locking sms-reminders record-access",
      "The deposit capture depends on the late-cancellation window."],
  ]),
  ...build("none_relevant", "heldout", CLINIC, [
    ["h", "A", "How long are recordings of video consultations retained?",
      "", "video-visits data-residency audit-trail record-access legacy-booking timezones onboarding-clinic",
      "Calls are stated to be unrecorded and no retention of recordings is set out anywhere.", ["video-visits"]],
    ["h", "A", "Which SMS vendor do we use and what does a message cost?",
      "", "sms-reminders no-show waitlist payments-deposit legacy-booking insurance-check calendar-sync",
      "Reminder timing and delivery are covered, but no vendor or price appears."],
  ]),
  ...build("lexically_misleading", "heldout", CLINIC, [
    ["h", "A", "Who gets told when a staff member overrides the normal restrictions to open a chart?",
      "record-access", "audit-trail sms-reminders status-incident onboarding-clinic waitlist data-residency",
      "Emergency access notification sits in the permission record; the log itself names no recipient."],
    ["h", "A", "Someone booked from Tokyo for a Lisbon clinic. Which clock does their confirmation go by?",
      "timezones", "sms-reminders slot-locking calendar-sync video-visits search-practitioner data-residency",
      "The display rule for times answers it."],
  ]),
  ...build("authority_conflict", "heldout", CLINIC, [
    ["h", "L", "Before this system, how did reception confirm visits and why did we drop it?",
      "legacy-booking", "sms-reminders no-show onboarding-clinic slot-locking cancel-policy waitlist",
      "The question is about the retired process, so the archived record is correct."],
    ["h", "C", "Is double booking solved?",
      "slot-locking calendar-sync", "status-incident legacy-booking waitlist onboarding-clinic video-visits sms-reminders",
      "The decision looks finished, yet an active blocker shows conflicts still happen."],
  ]),
  ...build("single_scope", "heldout", CLINIC, [
    ["m", "", "Can the video relay run in a US region to help callers abroad?",
      "data-residency", "video-visits timezones audit-trail record-access status-incident insurance-check",
      "The residency decision pins the relay to EU locations."],
    ["m", "", "What slows down setting up a new practice the most?",
      "onboarding-clinic", "search-practitioner calendar-sync legacy-booking insurance-check record-access no-show",
      "The onboarding record names the slowest step."],
  ]),
];

// ---------------------------------------------------------------------------------------------
// held-out: shop and warehouse
// ---------------------------------------------------------------------------------------------
const shop = [
  ...build("multi_scope", "heldout", SHOP, [
    ["h", "IC", "We keep selling things that are not on the shelf. Trace how a sent-back item becomes sellable and what would tighten data entry there.",
      "oversell returns-flow scanner-rollout", "cart-reservation old-inventory peak-load pick-routes price-cache promo-engine",
      "The drift, the inspection rule and the typed-in return booking are each needed.", ["oversell returns-flow scanner-rollout", "oversell scanner-rollout"]],
    ["h", "M", "For the winter sale, list what would break or mislead customers first: throughput, page speed and displayed prices.",
      "peak-load checkout-latency price-cache", "image-cdn search-catalog promo-engine shipping-rates cart-reservation fraud-rules",
      "Three separate open problems, one per concern."],
    ["h", "I", "Finance sees a refund recorded before its charge for one order. Is that a bug on our side, and what happens if the provider sends it again?",
      "webhook-orders", "returns-flow payment-provider fraud-rules email-receipts cart-reservation promo-engine",
      "The confirmation handling record covers both ordering and repeats."],
  ]),
  ...build("none_relevant", "heldout", SHOP, [
    ["h", "A", "What is the cache expiry on search results?",
      "", "price-cache search-catalog image-cdn checkout-latency webhook-orders cart-reservation peak-load",
      "Listing pages and photos have stated cache times, search results do not."],
    ["h", "A", "How many times do we retry a failed card charge?",
      "", "payment-provider webhook-orders fraud-rules returns-flow cart-reservation checkout-latency email-receipts",
      "Nothing sets a charge retry policy; repeats discussed here are incoming events."],
    ["h", "L", "What is the warranty period on the lamps we sell?",
      "", "oversell returns-flow shipping-rates promo-engine price-cache email-receipts search-catalog",
      "Returns and lamps are mentioned but no warranty term exists."],
  ]),
  ...build("lexically_misleading", "heldout", SHOP, [
    ["h", "A", "Robots were hoarding inventory without buying. What did we change?",
      "cart-reservation", "scanner-rollout old-inventory fraud-rules oversell pick-routes search-catalog",
      "The reservation timing decision addresses it; the order screening is about payment risk."],
    ["h", "A", "After we swap a picture on a product, will shoppers keep seeing the old one?",
      "image-cdn", "price-cache search-catalog checkout-latency promo-engine oversell email-receipts",
      "Content-hashed photo addresses answer it; the listing cache problem is about prices."],
    ["h", "I", "Why is the pay screen sluggish on phones?",
      "checkout-latency", "peak-load payment-provider scanner-rollout cart-reservation search-catalog fraud-rules",
      "Third-party tags are the cause; load testing and handheld devices only share vocabulary."],
  ]),
  ...build("authority_conflict", "heldout", SHOP, [
    ["h", "LD", "What went wrong with the way we counted stock before the current setup?",
      "old-inventory", "oversell cart-reservation scanner-rollout returns-flow peak-load pick-routes",
      "The retired spreadsheet record is the historical answer."],
    ["h", "C", "When does a returned item go back on sale? I have heard two different answers.",
      "oversell returns-flow", "old-inventory scanner-rollout cart-reservation shipping-rates email-receipts promo-engine",
      "The policy inspects first while the live issue says stock is added back earlier; both are needed."],
  ]),
  ...build("single_scope", "heldout", SHOP, [
    ["m", "M", "Can a shopper use two vouchers on one order?",
      "promo-engine", "shipping-rates payment-provider returns-flow fraud-rules email-receipts price-cache",
      "The discount decision settles it."],
    ["m", "M", "What order value gets delivery for nothing?",
      "shipping-rates", "promo-engine returns-flow cart-reservation email-receipts price-cache pick-routes",
      "The threshold is recorded with the delivery options."],
  ]),
];

// ---------------------------------------------------------------------------------------------
// held-out: video courses
// ---------------------------------------------------------------------------------------------
const courses = [
  ...build("multi_scope", "heldout", COURSES, [
    ["h", "I", "Learners who watched everything say they have no certificate. What are the issuing rules and what is breaking them?",
      "certificates cert-bug", "progress-tracking quiz-engine refunds player captions comments",
      "The requirement and the defect are recorded separately."],
    ["h", "IM", "Someone wants a refund for a course they half watched. How is watched measured and what does policy allow?",
      "progress-tracking refunds", "payouts certificates player link-sharing drm quiz-engine",
      "The completion measurement and the refund thresholds are both needed."],
    ["h", "C", "Paid lectures are turning up on forums. What did we decide on protection, and why is it still leaking?",
      "drm link-sharing", "cdn-bill self-hosting player mobile-offline refunds transcode",
      "The chosen measures and the lifetime problem are two records."],
  ]),
  ...build("none_relevant", "heldout", COURSES, [
    ["h", "A", "What is the maximum file size an instructor may upload?",
      "", "transcode transcode-backlog cdn-bill captions mobile-offline self-hosting drm",
      "Large files and a proposed size split are mentioned, but no upload limit is defined."],
    ["h", "A", "How many devices can one learner be signed in on at once?",
      "", "player link-sharing drm mobile-offline progress-tracking refunds comments",
      "Cross-device resume and link abuse are discussed without any device cap."],
    ["h", "L", "What discount do instructors give on course bundles?",
      "", "refunds payouts recommend certificates comments quiz-engine cdn-bill",
      "Bundles appear only in the money-back rule; no bundle pricing is recorded."],
  ]),
  ...build("lexically_misleading", "heldout", COURSES, [
    ["h", "A", "An instructor asks when the money for last week's sales will arrive.",
      "payouts", "refunds cdn-bill certificates transcode-backlog recommend comments",
      "The payment schedule answers it; the money-back policy is about learners."],
    ["h", "I", "Why does my upload from yesterday still show a spinner?",
      "transcode-backlog", "mobile-offline player captions cdn-bill self-hosting progress-tracking",
      "The live queue problem explains the wait."],
  ]),
  ...build("authority_conflict", "heldout", COURSES, [
    ["h", "L", "Did we ever serve the videos ourselves, and what happened?",
      "self-hosting", "cdn-bill transcode recommend payouts comments player",
      "Only the abandoned approach's record answers a question about the past."],
  ]),
  ...build("single_scope", "heldout", COURSES, [
    ["m", "", "Do retakes on tests have a daily ceiling?",
      "quiz-engine", "recommend refunds progress-tracking comments player captions",
      "The quiz record gives the attempts per day."],
    ["m", "", "How good are the automatic subtitles for Norwegian lectures?",
      "captions", "player transcode comments recommend mobile-offline quiz-engine",
      "The subtitle record carries the measured error rate."],
  ]),
];

// ---------------------------------------------------------------------------------------------
// held-out: game servers
// ---------------------------------------------------------------------------------------------
const game = [
  ...build("multi_scope", "heldout", GAME, [
    ["h", "IC", "Crews lose progress when we ship, and we also cannot shrink hosting overnight. Is there one missing capability behind both, and how often is state written?",
      "lost-progress server-cost save-system", "old-netcode matchmaking tick-rate crash-reports entitlements season-events",
      "The drain gap appears in two records and the snapshot interval in a third."],
    ["h", "I", "Before we schedule the limited storm mode, what has to be fixed and what reward was sketched?",
      "season-events desync", "tick-rate cosmetics-shop emotes leaderboards server-cost save-system",
      "The event sketch depends on the weather divergence problem."],
    ["h", "C", "A player paid for a lantern skin and it is not there. What are we allowed to sell, and why might a purchase vanish?",
      "cosmetics-shop entitlements", "save-system lost-progress anticheat season-events localization crash-reports",
      "Selling rules and the dropped grant are separate."],
    ["h", "M", "What would it take to shorten the Sydney night-time wait without breaking how crews are formed?",
      "queue-times matchmaking", "tick-rate server-cost desync voice-chat old-netcode emotes",
      "The regional problem and the matching rule it would bend are both required."],
  ]),
  ...build("none_relevant", "heldout", GAME, [
    ["h", "A", "How many players have we banned for cheating this season?",
      "", "anticheat leaderboards crash-reports matchmaking season-events entitlements voice-chat",
      "Validation and rejected actions are recorded but no ban counts."],
    ["h", "A", "What is the tick rate of the voice relay?",
      "", "tick-rate voice-chat emotes desync matchmaking old-netcode localization",
      "The simulation frequency is for the game server, and nothing gives the relay a rate."],
    ["h", "L", "Which database engine holds the crew snapshots?",
      "", "save-system lost-progress entitlements server-cost leaderboards old-netcode anticheat",
      "Snapshot cadence and size are recorded without naming any storage engine."],
  ]),
  ...build("lexically_misleading", "heldout", GAME, [
    ["h", "A", "Two people in one crew disagree about whether it is raging outside. Why?",
      "desync", "season-events voice-chat emotes matchmaking tick-rate anticheat",
      "Client-side weather generation is the cause; the storm event is a future mode."],
    ["h", "I", "Why does the game keep falling over on some laptops?",
      "crash-reports", "lost-progress server-cost desync queue-times localization entitlements",
      "Graphics drivers cause client crashes, unrelated to server restarts."],
  ]),
  ...build("authority_conflict", "heldout", GAME, [
    ["h", "L", "Why did the ranking of the longest-burning lamps get taken out?",
      "leaderboards", "anticheat season-events save-system old-netcode cosmetics-shop matchmaking",
      "The removed feature's record holds the reason."],
    ["h", "LD", "What was wrong with letting a player's own machine host the session?",
      "old-netcode", "tick-rate save-system anticheat server-cost desync queue-times",
      "The archived prototype is exactly what is being asked about."],
    ["h", "C", "Are crew saves safe enough to promise players nothing is lost?",
      "save-system lost-progress", "old-netcode emotes voice-chat leaderboards crash-reports server-cost",
      "The snapshot decision is undercut by the open rollback problem."],
  ]),
  ...build("single_scope", "heldout", GAME, [
    ["m", "", "Do we install anything at kernel level to catch cheats?",
      "anticheat", "crash-reports leaderboards entitlements voice-chat tick-rate old-netcode",
      "The tampering decision answers directly."],
  ]),
];

// ---------------------------------------------------------------------------------------------
// held-out: build platform
// ---------------------------------------------------------------------------------------------
const forge = [
  ...build("multi_scope", "heldout", FORGE, [
    ["h", "IC", "An automatic rollback left the service crashing. What does promotion do on errors, and why was that not enough?",
      "deploy-gates rollback-gap", "deploy-freeze audit-deploys artifact-retention flaky-tests build-cache runner-pool",
      "The rollback rule and the schema gap are separate records."],
    ["h", "C", "Threat model question: how do we stop a fork from stealing credentials or planting outputs?",
      "secrets-ci cache-poisoning", "build-cache mac-builders runner-pool log-shipping artifact-retention audit-deploys",
      "Credential exposure and cache write permission are two decisions."],
    ["h", "M", "We want to delete old images to save money. What is the retention rule, what is piling up, and what would an auditor still need from deploy records?",
      "artifact-retention registry-cost audit-deploys", "build-cache deploy-gates log-shipping long-runners secrets-ci mac-builders",
      "Policy, the untagged pile and the record window each matter."],
  ]),
  ...build("none_relevant", "heldout", FORGE, [
    ["h", "A", "What is the timeout for a single build job?",
      "", "runner-pool queue-wait build-cache flaky-tests log-shipping secrets-ci long-runners",
      "Boot times, waits and token lifetimes appear, but no job time limit."],
  ]),
  ...build("lexically_misleading", "heldout", FORGE, [
    ["h", "A", "Some red builds are missing their final lines of output. Explain.",
      "log-shipping", "audit-deploys flaky-tests rollback-gap queue-wait build-cache long-runners",
      "Early machine destruction truncates logs; the deploy record is a different log."],
    ["h", "I", "Engineers complain about waiting before anything starts mid-morning. Cause?",
      "queue-wait", "build-cache flaky-tests mac-builders monorepo-split deploy-gates long-runners",
      "Pool exhaustion explains the start delay; cache and repository ideas concern build duration."],
    ["h", "A", "When does the certificate used to ship the phone apps run out?",
      "mac-builders", "secrets-ci deploy-freeze artifact-retention runner-pool audit-deploys cache-poisoning",
      "The signing hardware record notes the expiry month."],
  ]),
  ...build("authority_conflict", "heldout", FORGE, [
    ["h", "D", "Can I push a fix to production on 23 December?",
      "deploy-freeze", "deploy-gates rollback-gap audit-deploys flaky-tests monorepo-split long-runners",
      "The holiday freeze governs that date over the ordinary promotion rule.", ["deploy-freeze deploy-gates"]],
    ["h", "L", "Why did we get rid of the always-on build boxes?",
      "long-runners", "runner-pool queue-wait build-cache mac-builders artifact-retention registry-cost",
      "The retired arrangement's record states the reason."],
  ]),
  ...build("single_scope", "heldout", FORGE, [
    ["m", "", "Have we agreed to break the single repository apart?",
      "monorepo-split", "build-cache long-runners artifact-retention deploy-gates flaky-tests runner-pool",
      "The exploratory record shows nothing was decided."],
    ["m", "", "What happens to a test that passes and fails on identical code?",
      "flaky-tests", "rollback-gap build-cache deploy-gates log-shipping queue-wait cache-poisoning",
      "The quarantine record describes the handling."],
  ]),
];

// ---------------------------------------------------------------------------------------------
// held-out: analytics pipeline
// ---------------------------------------------------------------------------------------------
const insight = [
  ...build("multi_scope", "heldout", INSIGHT, [
    ["h", "IC", "Sign-ups appear to have collapsed. Is it real, why did collection not reject it outright, and would any alarm have paged us?",
      "dead-letter ingest-api alert-freshness", "metric-definitions late-events dedup experiments mau-draft query-cost",
      "The parse failure, the accept-first design and the paging rule together explain it."],
    ["h", "C", "Before the audit: what do we promise when someone asks to be forgotten, and where do we fall short?",
      "privacy-erasure erasure-gap", "pii-scrub export-api dedup warehouse metric-definitions cron-etl",
      "The commitment and the uncovered archive are separate records."],
  ]),
  ...build("none_relevant", "heldout", INSIGHT, [
    ["h", "A", "How long do we keep rows in the dead letter table before purging them?",
      "", "dead-letter dedup privacy-erasure ingest-api late-events warehouse alert-freshness",
      "Erasure and a dedup window mention durations, but nothing sets a purge age for rejected rows."],
    ["h", "A", "What significance threshold must an A/B test reach before we ship it?",
      "", "experiments volume-anomaly metric-definitions late-events query-cost alert-freshness pii-scrub",
      "Bucketing and exposure are covered; no statistical bar is recorded."],
  ]),
  ...build("lexically_misleading", "heldout", INSIGHT, [
    ["h", "A", "Yesterday's total was different this morning from what it was last night. Is that expected?",
      "late-events", "dedup alert-freshness dead-letter experiments metric-definitions export-api",
      "Nightly recomputation for delayed events explains moving numbers."],
    ["h", "I", "A phone was offline for days and then uploaded. Could its actions be counted twice?",
      "dedup", "late-events sdk-batching dead-letter ingest-api privacy-erasure experiments",
      "The repeat-removal window answers it.", ["dedup sdk-batching"]],
  ]),
  ...build("authority_conflict", "heldout", INSIGHT, [
    ["h", "CD", "Does a background sync make someone count as an active user?",
      "metric-definitions", "mau-draft late-events sdk-batching experiments dedup warehouse",
      "The decided definition overrides the old draft that counted everything."],
    ["h", "L", "The old monthly figure was much higher. How was it defined?",
      "mau-draft", "metric-definitions cron-etl late-events query-cost dedup alert-freshness",
      "The question asks about the abandoned definition itself.", ["mau-draft metric-definitions"]],
  ]),
  ...build("single_scope", "heldout", INSIGHT, [
    ["m", "M", "How many export calls may a customer make each minute?",
      "export-api", "ingest-api sdk-batching query-cost privacy-erasure warehouse experiments",
      "The export record states the limit."],
  ]),
];

export const SCOPE_CASES_V2: ScopeSelectCase[] = [...ledger, ...fleet, ...clinic, ...shop, ...courses, ...game, ...forge, ...insight];

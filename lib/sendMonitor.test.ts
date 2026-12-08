import assert from "node:assert/strict";
import { test } from "node:test";
import { Cell, isBad, isSendStep, issues, nextSend, SCHEDULE, Sends, statusFor, total, utcBounds, weekEnd } from "./sendMonitor";

// Fixed "now": Wednesday 2026-11-11 22:00 UTC (2:00 PM Pacific). Send days are relative to it.
// The week of Tue 2026-11-10 (Mon 9 - Sun 15) is still in progress; earlier weeks are complete.
const NOW = Date.parse("2026-11-11T22:00:00Z");
const tue = SCHEDULE.find((p) => p.id === "scheduling")!; // Tuesday, rolling
const ops = SCHEDULE.find((p) => p.id === "inventory")!; // Operations: Tuesday, rolling
const fixed = SCHEDULE.find((p) => p.id === "accounting")!; // Tuesday, fixed weekday
const wed = SCHEDULE.find((p) => p.id === "pos")!; // Wednesday, fixed weekday
// A week: sent = weekly emails sent Mon-Sun (email_stats); the rest defaults to "all on the send day, nothing waiting".
const c = (sent: number, o: Partial<Cell> = {}): Cell => ({ sent, onDay: sent, welcome: 0, logOnTime: sent, late: 0, pending: 0, overdue: 0, ...o });
const S = (id: string, days: Record<string, Cell>): Sends => ({ [id]: days });

/* Sent counts */
test("1. sent on its scheduled day (complete week), compared with the previous week", () => {
  const s = statusFor(S(tue.id, { "2026-10-27": c(900), "2026-11-03": c(950) }), tue, "2026-11-03", NOW);
  assert.equal(s.k, "sent"); assert.equal(s.sent, 950); assert.equal(s.change, 6); assert.equal(s.why, undefined);
});

test("2. rolling campaign: follow-ups sent on other days of the week are counted and explained", () => {
  const s = statusFor(S(tue.id, { "2026-10-27": c(2000), "2026-11-03": c(2365, { onDay: 707 }) }), tue, "2026-11-03", NOW);
  assert.equal(s.k, "sent"); assert.equal(s.sent, 2365);
  assert.match(s.why!, /707 sent on Tuesday, 1,658 on other days this week\./);
});

test("3. welcome emails are shown apart and not counted in Sent", () => {
  const s = statusFor(S(tue.id, { "2026-11-03": c(346, { welcome: 171 }) }), tue, "2026-11-03", NOW);
  assert.equal(s.sent, 346); assert.match(s.why!, /Plus 171 welcome emails \(first email after joining\), not counted here\./);
});

test("4. total = weekly emails actually sent; waiting and welcome emails are not added", () => {
  assert.equal(total(c(15, { pending: 7, welcome: 4, overdue: 2 })), 15);
  assert.equal(total(undefined), 0);
});

/* Regression: Operations, Tue 2026-11-24 (dashboard showed 6 sent, 585 waiting; Mautic had sent 346 weekly emails) */
test("5. Operations Nov 24: emails Mautic sent but still lists as waiting -> Stuck, with the real count", () => {
  const now = Date.parse("2026-11-25T17:12:00Z");
  const sends = S(ops.id, { "2026-11-17": c(2365, { onDay: 707 }), "2026-11-24": c(346, { onDay: 346, logOnTime: 6, pending: 585, overdue: 585, overdueSent: 340, welcome: 171, prevSpan: 2200 }) });
  const s = statusFor(sends, ops, "2026-11-24", now);
  assert.equal(s.sent, 346); // not 6
  assert.equal(s.k, "stuck"); assert.equal(s.label, "Stuck"); assert.ok(isBad(s.k));
  assert.match(s.why!, /^245 emails due this week did not go out\. 340 went out but Mautic still lists them as waiting, so those contacts' next emails are not scheduled\. Check the campaign job/);
  assert.deepEqual(issues(sends, [ops], now).map((x) => x.s.k), ["stuck"]);
});

test("6. stuck emails that could not be checked one by one are still reported", () => {
  const s = statusFor(S(tue.id, { "2026-11-03": c(1000, { overdue: 6000 }) }), tue, "2026-11-03", NOW);
  assert.equal(s.k, "stuck"); assert.match(s.why!, /^6,000 emails due this week are still listed as waiting in Mautic\./);
});

test("7. a few stuck emails (below stuckMin) are mentioned but do not change the status", () => {
  const s = statusFor(S(tue.id, { "2026-11-03": c(1000, { overdue: 3, overdueSent: 1 }) }), tue, "2026-11-03", NOW);
  assert.equal(s.k, "sent"); assert.match(s.why!, /2 emails due this week did not go out\. 1 went out but Mautic still lists/);
});

/* Regression: Scheduling overcount (the event log marks ~20% more emails done than were sent) */
test("8. Sent comes from email_stats; the event log is only used for the late share", () => {
  const s = statusFor(S(tue.id, { "2026-10-27": c(2600), "2026-11-03": c(2526, { logOnTime: 3011, late: 94, lateFirst: "2026-11-04 17:00:00" }) }), tue, "2026-11-03", NOW);
  assert.equal(s.sent, 2526); assert.equal(s.k, "sent"); // 94 of 3,105 logged = 3% late: below latePercent
  assert.match(s.why!, /94 emails were due Tuesday but sent on Wednesday Nov 4/);
});

/* Late */
test("9. one day late on a rolling campaign: Out of Sequence, actual date in plain English", () => {
  const s = statusFor(S(tue.id, { "2026-10-27": c(900), "2026-11-03": c(900, { onDay: 0, logOnTime: 0, late: 900, lateFirst: "2026-11-04 18:02:00" }) }), tue, "2026-11-03", NOW);
  assert.equal(s.k, "late"); assert.equal(s.label, "Out of Sequence"); assert.equal(s.change, 0);
  assert.equal(s.why, "0 sent on Tuesday, 900 on other days this week. 900 emails were due Tuesday but sent on Wednesday Nov 4 (1 day late). Upcoming follow-up emails will now go out on Wednesday.");
});

test("10. several days late", () => {
  const s = statusFor(S(tue.id, { "2026-11-03": c(3902, { onDay: 0, logOnTime: 0, late: 3902, lateFirst: "2026-11-05 17:02:00", lateLast: "2026-11-05 17:13:00" }) }), tue, "2026-11-03", NOW);
  assert.equal(s.k, "late"); assert.match(s.why!, /sent on Thursday Nov 5 \(2 days late\)/);
});

test("11. fixed-weekday campaign: late note does not claim the next emails move; next send stays on the weekday", () => {
  const s = statusFor(S(fixed.id, { "2026-11-03": c(1000, { onDay: 100, logOnTime: 100, late: 900, lateFirst: "2026-11-04 16:00:00" }) }), fixed, "2026-11-03", NOW);
  assert.equal(s.k, "late"); assert.equal(s.label, "Sent Late"); assert.doesNotMatch(s.why!, /Upcoming follow-up/);
  assert.equal(nextSend(S(fixed.id, {}), fixed, null, NOW), "2026-11-17");
});

test("12. a few late emails on a mostly on-time day stay 'Sent' but are explained", () => {
  const s = statusFor(S(tue.id, { "2026-11-03": c(980, { onDay: 950, logOnTime: 950, late: 30, lateFirst: "2026-11-04 08:00:00" }) }), tue, "2026-11-03", NOW);
  assert.equal(s.k, "sent"); assert.match(s.why!, /30 emails were due Tuesday/);
});

/* Not sent / waiting / due */
test("13. genuinely not sent", () => {
  const s = statusFor(S(tue.id, { "2026-11-03": c(0) }), tue, "2026-11-03", NOW);
  assert.equal(s.k, "missing"); assert.equal(s.label, "Not Sent"); assert.ok(isBad(s.k));
});

test("14. still pending: due inside the window, waiting after it", () => {
  // Wed 2026-11-11 is today; before 12:00 IST Thu (= 22:30 Wed Pacific) it is "due"
  assert.equal(statusFor(S(wed.id, { "2026-11-11": c(0, { pending: 5000 }) }), wed, "2026-11-11", NOW).k, "due");
  const after = Date.parse("2026-11-12T07:00:00Z");
  const s = statusFor(S(wed.id, { "2026-11-11": c(0, { pending: 5000 }) }), wed, "2026-11-11", after);
  assert.equal(s.k, "pending"); assert.equal(s.label, "Waiting"); assert.match(s.why!, /^5,000 emails due Wednesday/);
});

test("15. today's partial send is 'Due today' (counted on the send day), not a volume drop", () => {
  const s = statusFor(S(wed.id, { "2026-11-04": c(5000), "2026-11-11": c(76, { pending: 5000 }) }), wed, "2026-11-11", NOW);
  assert.equal(s.k, "due"); assert.equal(s.why, "76 sent so far, 5,000 still to go.");
});

test("16. a send day still to come is Upcoming; a week that could not be loaded is Not checked", () => {
  assert.equal(statusFor(S(tue.id, {}), tue, "2026-11-17", NOW).k, "upcoming");
  assert.equal(statusFor(S(tue.id, {}), tue, "2026-11-03", NOW).k, "unknown");
});

/* Comparisons */
test("17. previous-send comparison skips weeks with nothing sent", () => {
  const s = statusFor(S(tue.id, { "2026-10-20": c(1000), "2026-10-27": c(0), "2026-11-03": c(500) }), tue, "2026-11-03", NOW);
  assert.equal(s.prev!.date, "2026-10-20"); assert.equal(s.prev!.count, 1000); assert.equal(s.change, -50); assert.equal(s.k, "low");
});

test("18. a week in progress is compared with the same days of last week, not the whole week", () => {
  const sends = S(tue.id, { "2026-11-03": c(2365), "2026-11-10": c(700, { prevSpan: 720 }) });
  const s = statusFor(sends, tue, "2026-11-10", NOW);
  assert.equal(s.k, "sent"); assert.equal(s.change, -3); assert.deepEqual(s.prev, { date: "2026-11-03", count: 720, partial: true });
  const low = statusFor(S(tue.id, { "2026-11-03": c(2365), "2026-11-10": c(300, { prevSpan: 720 }) }), tue, "2026-11-10", NOW);
  assert.equal(low.k, "low"); assert.match(low.why!, /fewer emails than the same days last week \(720\)/);
  // without the same-days number there is no fair comparison, so no change and no "low"
  const none = statusFor(S(tue.id, { "2026-11-03": c(2365), "2026-11-10": c(300) }), tue, "2026-11-10", NOW);
  assert.equal(none.change, null); assert.equal(none.k, "sent");
});

/* Alerts and schedule */
test("19. issues are the same whichever instance filter is used; stuck counts as an alert", () => {
  const sends: Sends = { scheduling: { "2026-11-10": c(0) }, inventory: { "2026-11-10": c(100, { overdue: 50, overdueSent: 0 }) }, pos: { "2026-11-11": c(0, { pending: 10 }) } };
  const all = issues(sends, SCHEDULE.filter((p) => sends[p.id]), NOW).map((x) => `${x.p.id}:${x.s.k}`);
  const alta = issues(sends, SCHEDULE.filter((p) => p.instance === "altametrics" && sends[p.id]), NOW).map((x) => `${x.p.id}:${x.s.k}`);
  assert.deepEqual(all, ["scheduling:missing", "inventory:stuck"]); assert.deepEqual(alta, all); // POS is still due today, not an issue
});

test("20. rolling campaign: next send follows Mautic's queue when it is sooner", () => {
  assert.equal(nextSend(S(tue.id, {}), tue, "2026-11-12 17:00:00", NOW), "2026-11-12");
  assert.equal(nextSend(S(tue.id, {}), tue, null, NOW), "2026-11-17");
});

test("21. schedule: new campaign first, old one kept for history; ids unique", () => {
  assert.deepEqual(SCHEDULE.find((p) => p.id === "timeclock")!.campaigns, [530, 337]);
  assert.deepEqual(ops.campaigns, [532, 529, 335]);
  assert.deepEqual(SCHEDULE.find((p) => p.id === "scheduling")!.campaigns, [533, 332]);
  assert.equal(new Set(SCHEDULE.map((p) => p.id)).size, SCHEDULE.length);
  SCHEDULE.forEach((p) => { assert.ok(p.campaigns.length > 0); assert.ok(p.weekday >= 0 && p.weekday <= 6); });
});

test("22. send day bounds follow Pacific time, including daylight saving; weeks run Monday-Sunday", () => {
  assert.deepEqual(utcBounds("2026-10-20"), ["2026-10-20 07:00:00", "2026-10-21 07:00:00"]);
  assert.deepEqual(utcBounds("2026-11-10"), ["2026-11-10 08:00:00", "2026-11-11 08:00:00"]);
  assert.equal(weekEnd("2026-11-24"), "2026-11-29"); assert.equal(weekEnd("2026-11-23"), "2026-11-29"); assert.equal(weekEnd("2026-11-29"), "2026-11-29");
});

test("send steps include the Postal distribution steps (Timeclock campaign 530)", () => {
  assert.equal(isSendStep({ type: "email.send" }), true);
  assert.equal(isSendStep({ type: "postal.send_email_distribution" }), true);
  assert.equal(isSendStep({ type: "lead.tags" }), false);
  assert.equal(isSendStep({ type: "campaign.jump_to_event" }), false);
  assert.equal(isSendStep({}), false);
});

/* Each email belongs to the week it was due */
test("emails sent in a later week count in the week they were due, and are taken out of the week they went out", () => {
  // Scheduling: emails due Nov 3 were stuck and Mautic sent them on Mon Nov 9 (next week)
  const sends = S(tue.id, { "2026-11-03": c(100, { lateOut: 400, lateOutFirst: "2026-11-09 18:00:00", lateOutLast: "2026-11-09 19:00:00" }), "2026-11-10": c(900, { carriedIn: 400 }) });
  assert.equal(total(sends[tue.id]["2026-11-03"]), 500); assert.equal(total(sends[tue.id]["2026-11-10"]), 500);
  const s = statusFor(sends, tue, "2026-11-03", NOW);
  assert.match(s.why!, /400 emails due this week went out in a later week \(Mon, Nov 9\) and are counted here\./);
  assert.match(statusFor(sends, tue, "2026-11-10", NOW).why!, /400 emails sent this week were due in an earlier week and are counted in that week\./);
});

test("a replaced campaign's emails are followed contact by contact (Timeclock 337 -> 530, week of Nov 17)", () => {
  const moved = { sent: 459, add: 459, sentFirst: "2026-12-01 18:00:00", sentLast: "2026-12-02 19:00:00", waiting: 1145, waitingFirst: "2026-12-08 18:00:00", waitingLast: "2026-12-15 18:00:00", dnc: 3, left: 180, noEmail: 5, lost: 0 };
  const now = Date.parse("2026-12-07T15:00:00Z");
  const s = statusFor(S(tue.id, { "2026-11-17": c(0, { logOnTime: 0, moved, welcome: 633 }) }), tue, "2026-11-17", now);
  assert.equal(s.sent, 459); assert.equal(s.k, "pending"); // most of the week still waits in the new campaign
  assert.match(s.why!, /459 emails due Tuesday in the replaced campaign went out later through the new campaign \(Dec 1 to Dec 2\)\./);
  assert.match(s.why!, /1,145 emails due Tuesday in the replaced campaign are queued in the new campaign for Dec 8 to Dec 15 \(the new campaign started/);
  assert.match(s.why!, /180 emails due Tuesday will not go out: the contact left the campaign/);
  assert.match(s.why!, /3 emails due Tuesday will not go out: the contact unsubscribed or bounced \(Do Not Contact\)\./);
  assert.match(s.why!, /5 emails due Tuesday: the new campaign ran the step but Mautic recorded no email\./);
});

test("nothing sent yet but queued in the new campaign is Waiting; nothing sent and nothing queued is Not Sent with the reason", () => {
  const now = Date.parse("2026-12-07T15:00:00Z");
  const w = statusFor(S(tue.id, { "2026-11-24": c(0, { moved: { sent: 0, add: 0, waiting: 2, waitingFirst: "2026-12-08 18:00:00", dnc: 0, left: 0, noEmail: 0, lost: 0 } }) }), tue, "2026-11-24", now);
  assert.equal(w.k, "pending"); assert.match(w.why!, /^2 emails due Tuesday have not gone out yet\. 2 emails due Tuesday in the replaced campaign are queued in the new campaign for Tue, Dec 8 \(/);
  const n = statusFor(S(tue.id, { "2026-11-24": c(0, { welcome: 2242, due: 40, moved: { sent: 0, add: 0, waiting: 0, dnc: 0, left: 2, noEmail: 0, lost: 0 } }) }), tue, "2026-11-24", now);
  assert.equal(n.k, "missing"); assert.match(n.why!, /2 emails due Tuesday will not go out: the contact left the campaign.*Only 2,242 emails of the welcome step/);
});

test("emails still in a live campaign's queue long after they were due, with nothing sent: Stuck", () => {
  const s = statusFor(S(tue.id, { "2026-11-03": c(0, { pending: 1968, overdue: 1968 }) }), tue, "2026-11-03", NOW);
  assert.equal(s.k, "stuck"); assert.match(s.why!, /Check the campaign job \(cron\)/);
});

test("a week with hardly anything due is 'Nothing due', not a failure", () => {
  const now = Date.parse("2026-12-07T15:00:00Z");
  const s = statusFor(S(tue.id, { "2026-11-24": c(0, { logOnTime: 0, welcome: 2242, due: 2, live: true, moved: { sent: 0, add: 0, waiting: 0, dnc: 0, left: 0, noEmail: 2, lost: 0 } }) }), tue, "2026-11-24", now);
  assert.equal(s.k, "none"); assert.equal(s.label, "Nothing due"); assert.equal(isBad(s.k), false);
  assert.match(s.why!, /^Only 2 emails were due in the week of Nov 24\..*Only 2,242 emails of the welcome step/);
  // with no published campaign left, nothing due is a real problem
  assert.equal(statusFor(S(tue.id, { "2026-11-24": c(0, { due: 0, live: false }) }), tue, "2026-11-24", now).k, "missing");
});

test("campaign replaced during the week: emails queued in the new campaign for next week show as Waiting (Scheduling Dec 8)", () => {
  const now = Date.parse("2026-12-08T19:00:00Z"); // Tuesday, before the alert time
  const mv = { sent: 0, add: 0, waiting: 3178, waitingFirst: "2026-12-15 16:00:00", waitingLast: "2026-12-15 17:00:00", dnc: 0, left: 12, noEmail: 0, lost: 0 };
  const s = statusFor(S(tue.id, { "2026-12-08": c(5, { onDay: 0, logOnTime: 0, moved: mv }) }), tue, "2026-12-08", now);
  assert.equal(s.k, "pending"); assert.equal(isBad(s.k), true);
  assert.match(s.why!, /^3,178 emails due this week have not gone out yet\./);
  assert.match(s.why!, /3,178 emails due Tuesday in the replaced campaign are queued in the new campaign for .*Dec 15/);
  assert.match(s.why!, /started the contacts' 7-day wait again/);
  assert.match(s.why!, /12 emails due Tuesday will not go out: the contact left the campaign/);
  // nothing sent at all: Waiting too, not "Due today"
  assert.equal(statusFor(S(tue.id, { "2026-12-08": c(0, { logOnTime: 0, moved: mv }) }), tue, "2026-12-08", now).k, "pending");
  // a normal Tuesday with its own emails still going out stays "Due today"
  assert.equal(statusFor(S(tue.id, { "2026-12-08": c(0, { pending: 900 }) }), tue, "2026-12-08", now).k, "due");
});

import { INSTANCES } from "./instances";

// Send Monitor: each product's JTBD nurture campaign sends its weekly emails. Per product and week (Monday-Sunday) it shows
// how many of those emails Mautic actually sent (email_stats), and uses Mautic's campaign event log to find emails that went
// out late, are still waiting, or are stuck. A send day is a Pacific calendar day, like "today" everywhere else on the dashboard.
// The event log alone is not trusted for "sent": it marks emails done that were never sent (unsubscribed or bounced contacts),
// and it can keep emails that did go out listed as waiting when Mautic's campaign job fails part way.
export const SEND_MONITOR = {
  timezone: "Asia/Kolkata",            // times shown to the team ("Last checked", the alert time)
  sendTimezone: "America/Los_Angeles", // the calendar the send days follow
  alertAfter: "12:00",    // IST: a send is marked "Not sent" when nothing has gone out by the first 12:00 IST after its day starts
  dropAlertPercent: 10,   // highlight only when the count is MORE than 10% lower than the previous send
  latePercent: 10,        // a send day counts as "Sent late" when more than 10% of its emails went out on a later day
  stuckAfterHours: 6,     // an email still listed as waiting this many hours after it was due counts as stuck
  stuckMin: 10,           // a week is marked "Stuck" from this many stuck emails (fewer are only mentioned)
  historyWeeks: 8,
  autoRefreshMinutes: 30,
};

// Weekly send day per product (0=Sun, 1=Mon, 2=Tue, 3=Wed ...) and the Mautic campaigns that send its weekly emails.
// The send day is the weekday the campaign's weekly step is restricted to in Mautic.
// rolling: the later steps of the campaign are set to "7 days after the previous email" with no weekday rule, so an email
// that goes out late moves that contact's next emails to the later weekday too. Fixed campaigns keep the weekday rule on every step.
// When a campaign is replaced, the old one stays in the list (after the new one) so the weeks before the switch keep their numbers.
export type Scheduled = { id: string; name: string; instance: string; weekday: number; campaigns: number[]; rolling: boolean; note?: string };
export const SCHEDULE: Scheduled[] = [
  { id: "payroll", name: "Payroll", instance: "payroll", weekday: 1, campaigns: [7], rolling: true },
  { id: "accounting", name: "Accounting", instance: "accounting", weekday: 2, campaigns: [4], rolling: false },
  // Scheduling: the nurture campaign is 533 "22104 | Buying Intent Campaign | Email Distribution | HR and Scheduling" (replaced 332 on 2026-12-08).
  { id: "scheduling", name: "Scheduling", instance: "altametrics", weekday: 2, campaigns: [533, 332], rolling: true },
  // Timeclock: the nurture campaign is 530 "22105 | Buying Intent Campaign | Email Distribution | Timeclock" (replaced 337 on 2026-11-24).
  // It sends with the Postal "Send Distribution Email" steps (see isSendStep).
  { id: "timeclock", name: "Timeclock", instance: "altametrics", weekday: 2, campaigns: [530, 337], rolling: true },
  // Operations (formerly Inventory): the eBooks are filed under 25206 | Operations; the nurture campaign is 532
  // "22106 | Buying Intent Campaign | Email Distribution | Operations" (replaced 529 on 2026-12-08, which replaced 335).
  { id: "inventory", name: "Operations", instance: "altametrics", weekday: 2, campaigns: [532, 529, 335], rolling: true },
  { id: "pos", name: "POS", instance: "plumpos", weekday: 3, campaigns: [9, 10], rolling: false },
  { id: "music", name: "Music", instance: "plumpos", weekday: 3, campaigns: [8], rolling: false },
];
export const DAYNAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// Campaign steps that send an email: Mautic's own "Send email" and the Postal plugin's "Send Distribution Email".
// Timeclock's campaign 530 sends only through the Postal steps (its "Send email" steps are never used), so counting
// only "email.send" showed Timeclock as waiting while its emails went out.
export const SEND_STEP_TYPES = ["email.send", "postal.send_email_distribution"];
export const isSendStep = (v: { type?: string }) => SEND_STEP_TYPES.includes(v.type || "");

// One product's week (Monday-Sunday), stored under the week's send day.
// "Weekly emails" are the campaign's email steps except the first one ("1 hour after the contact joins"), which goes out
// whenever someone joins; it is counted separately as welcome emails.
// Every weekly email belongs to the week it was DUE (its date in Mautic's campaign queue), not the week it went out:
// an email due on Tue Nov 17 that Mautic only sent on Fri Dec 4 counts as a late email of the week of Nov 17, and is
// taken out of the week of Dec 4 (see total()).
// Emails of a replaced (unpublished) campaign: Mautic never runs its queue again, so each of its emails that was still
// waiting when it was turned off is followed contact by contact (see Moved).
export type Moved = {
  sent: number;         // the same email reached the contact later (through the new campaign or any other way)
  add: number;          // of those, how many are not already in this week's `sent` (they went out in a later week, or not from the product's campaigns)
  sentFirst?: string; sentLast?: string;       // first and last of those send times (UTC text)
  waiting: number;      // not sent yet, but queued in the new campaign
  waitingFirst?: string; waitingLast?: string; // first and last queued time (UTC text)
  dnc: number;          // not sent: the contact unsubscribed or bounced (Do Not Contact), so Mautic does not email them
  left: number;         // not sent and never will be: the contact is no longer in the new campaign (left its segment)
  noEmail: number;      // the new campaign ran that step for the contact, but Mautic recorded no email
  lost: number;         // not sent, the contact is still in the new campaign, but that email is not queued for them
};
export type Cell = {
  sent: number;         // weekly emails Mautic actually sent this week, on any day (email_stats)
  onDay: number;        // of those, sent on the send day
  welcome: number;      // welcome emails (first step) sent this week, shown apart and not part of "sent"
  logOnTime: number;    // event log: weekly emails due on the send day that Mautic marked done that day
  late: number;         // event log: weekly emails due on the send day that Mautic marked done on a later day
  lateFirst?: string; lateLast?: string; // first and last of those later times (UTC text)
  pending: number;      // event log: weekly emails due on the send day that are still listed as waiting
  overdue: number;      // event log: weekly emails due this week, more than stuckAfterHours ago, still listed as waiting
  overdueSent?: number; // of those, how many went out anyway (Mautic did not record it); missing when there were too many to check
  prevSpan?: number;    // week in progress only: weekly emails sent the week before over the same days, for a fair comparison
  lateOut?: number;     // weekly emails due this week that Mautic sent in a later week (counted here, not there)
  lateOutFirst?: string; lateOutLast?: string; // first and last of those send times (UTC text)
  carriedIn?: number;   // of `sent`, emails that were due in an earlier week (counted in that week, not here)
  moved?: Moved;        // emails due this week in a replaced campaign, followed contact by contact
  due?: number;         // weekly emails due this week (live campaigns, and a replaced one until it was turned off), whatever happened to them
  live?: boolean;       // false when none of the product's campaigns is published
};
export type Sends = Record<string, Record<string, Cell>>; // sends[productId][send day]

/* Dates: send days are Pacific calendar days ("2026-10-26") */
export const fmtDate = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: SEND_MONITOR.sendTimezone }).format(d);
export const todayStr = () => fmtDate(new Date());
export const addDays = (s: string, n: number) => new Date(Date.parse(s + "T12:00:00Z") + n * 864e5).toISOString().slice(0, 10);
export const weekday = (s: string) => new Date(s + "T12:00:00Z").getUTCDay();
export const weekStart = (s: string) => addDays(s, -((weekday(s) + 6) % 7)); // Monday
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
// Milliseconds the send time zone is ahead of UTC at time t (negative for Pacific).
function offset(t: number) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: SEND_MONITOR.sendTimezone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" })
    .formatToParts(t).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - t;
}
// Midnight at the start of a send day, as a time (ms); the second step gets the daylight saving change right.
const startOf = (s: string) => { const g = Date.parse(s + "T00:00:00Z"); return g - offset(g - offset(g)); };
// Start and end of one send day as Mautic date-time text (UTC), end not included.
export function utcBounds(s: string) {
  const f = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " ");
  return [f(startOf(s)), f(startOf(addDays(s, 1)))];
}
// The first alertAfter (IST) after the send day starts.
function alertAt(s: string) {
  const st = startOf(s), ist = new Date(st + 5.5 * 36e5).toISOString().slice(0, 10);
  const a = Date.parse(`${ist}T${SEND_MONITOR.alertAfter}:00+05:30`);
  return a < st ? a + 864e5 : a;
}
export const alertText = (s: string) => `${SEND_MONITOR.alertAfter} IST ${new Date(alertAt(s)).toLocaleDateString("en-US", { weekday: "short", timeZone: SEND_MONITOR.timezone })}`;
// This product's send day in each of the last N weeks, this week included.
export function scheduledDates(p: Scheduled, today = todayStr()) {
  const ws = weekStart(today), out: string[] = [];
  for (let w = SEND_MONITOR.historyWeeks - 1; w >= 0; w--) out.push(addDays(ws, -7 * w + ((p.weekday + 6) % 7)));
  return out;
}
export const nice = (s: string, opt: Intl.DateTimeFormatOptions = { weekday: "short", month: "short", day: "numeric" }) =>
  new Date(s + "T12:00:00Z").toLocaleDateString("en-US", { ...opt, timeZone: "UTC" });
export const short = (x: number) => (x >= 1000 ? (x / 1000).toFixed(1) + "k" : String(x));
const num = (x: number) => (+x).toLocaleString("en-US");
// Mautic UTC text -> Pacific day, and a readable Pacific time ("Thu, Oct 22, 10:02 AM PT").
const utc = (s: string) => new Date(s.replace(" ", "T") + "Z");
export const pacificDay = (s: string) => fmtDate(utc(s));
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/* Status rules */
export type Kind = "upcoming" | "due" | "sent" | "late" | "low" | "pending" | "missing" | "stuck" | "unknown" | "none";
export type Prev = { date: string; count: number; partial?: boolean }; // partial: the same days of the previous week only
export type Status = { k: Kind; label: string; why?: string; sent: number; prev: Prev | null; change: number | null; cell?: Cell };
// Weekly emails due that week that actually went out, whenever they went: sent that week, minus the ones that belonged
// to an earlier week, plus this week's emails that went out later.
export const total = (c?: Cell) => (c ? c.sent - (c.carriedIn || 0) + (c.lateOut || 0) + (c.moved?.add || 0) : 0);
export const weekEnd = (s: string) => addDays(weekStart(s), 6); // Sunday

// Previous send = the most recent earlier week in which emails actually went out
// (a week with nothing sent is skipped so it doesn't distort the comparison)
function previous(sends: Sends, p: Scheduled, beforeDate: string): Prev | null {
  const e = Object.entries(sends[p.id] || {}).filter(([d, c]) => d < beforeDate && total(c) > 0).sort(([a], [b]) => a.localeCompare(b)).at(-1);
  return e ? { date: e[0], count: total(e[1]) } : null;
}
// Emails still listed as waiting long after they were due. Some may have gone out anyway (overdueSent): Mautic sent them
// but did not mark the step done, so those contacts' next emails are never scheduled.
export const stuckOf = (c: Cell) => ({ notSent: c.overdueSent == null ? null : Math.max(0, c.overdue - c.overdueSent), unrecorded: c.overdueSent ?? 0 });
function stuckText(c: Cell) {
  const { notSent, unrecorded } = stuckOf(c);
  if (notSent == null) return [`${num(c.overdue)} ${c.overdue === 1 ? "email" : "emails"} due this week ${c.overdue === 1 ? "is" : "are"} still listed as waiting in Mautic.`];
  return [notSent > 0 && `${num(notSent)} ${notSent === 1 ? "email" : "emails"} due this week did not go out.`,
    unrecorded > 0 && `${num(unrecorded)} went out but Mautic still lists them as waiting, so those contacts' next emails are not scheduled.`].filter(Boolean) as string[];
}

// "Fri, Dec 4" or "Dec 1 to Dec 8" (Pacific days) for two Mautic UTC times.
const dayRange = (a?: string, b?: string) => {
  if (!a) return "";
  const d1 = pacificDay(a), d2 = b ? pacificDay(b) : d1;
  return d1 === d2 ? nice(d1) : `${nice(d1, { month: "short", day: "numeric" })} to ${nice(d2, { month: "short", day: "numeric" })}`;
};
const emails = (n: number) => `${num(n)} ${n === 1 ? "email" : "emails"}`;
// What happened to this week's emails of a replaced campaign, contact by contact.
function movedText(m: Moved | undefined, day: string) {
  if (!m) return [];
  return [m.sent > 0 && `${emails(m.sent)} due ${day} in the replaced campaign went out later through the new campaign (${dayRange(m.sentFirst, m.sentLast)}).`,
    m.waiting > 0 && `${emails(m.waiting)} due ${day} in the replaced campaign ${m.waiting === 1 ? "is" : "are"} queued in the new campaign for ${dayRange(m.waitingFirst, m.waitingLast)} (the new campaign started the contacts' 7-day wait again).`,
    m.dnc > 0 && `${emails(m.dnc)} due ${day} will not go out: the contact unsubscribed or bounced (Do Not Contact).`,
    m.left > 0 && `${emails(m.left)} due ${day} will not go out: the contact left the campaign (no longer in its segment, e.g. points reached the limit or the JTBD changed).`,
    m.noEmail > 0 && `${emails(m.noEmail)} due ${day}: the new campaign ran the step but Mautic recorded no email.`,
    m.lost > 0 && `${emails(m.lost)} due ${day} did not go out and ${m.lost === 1 ? "is" : "are"} not queued in the new campaign.`].filter(Boolean) as string[];
}

export function statusFor(sends: Sends, p: Scheduled, date: string, now = Date.now()): Status {
  const t = fmtDate(new Date(now)), c = sends[p.id]?.[date], sent = total(c);
  // A week still in progress is compared with the same days of the week before, not with that whole week
  // (both counted as sent on those days).
  const inProgress = weekEnd(date) > t;
  let prev = previous(sends, p, date);
  if (inProgress && c?.prevSpan && prev?.date === addDays(date, -7)) prev = { date: prev.date, count: c.prevSpan, partial: true };
  const cmp = prev?.partial ? c!.sent : sent;
  const change = prev && sent > 0 && (!inProgress || prev.partial) ? Math.round(((cmp - prev.count) / prev.count) * 100) : null;
  const b = { sent, prev, change, cell: c };
  const day = DAYNAMES[weekday(date)];
  if (date > t) return { ...b, k: "upcoming", label: "Upcoming" };
  if (!c) return { ...b, k: "unknown", label: "Not checked", why: "This week could not be checked in Mautic. Click Refresh to try again." };
  const beforeAlert = now < alertAt(date);
  const m = c.moved, moved = movedText(m, day);
  // Today's send is still going out: shown as due until the alert time, not compared with last week yet.
  // (Not when the week's emails sit in a new campaign's queue for another day: that is shown as Waiting below.)
  if (date === t && beforeAlert && (c.pending > 0 || (c.onDay === 0 && !m?.waiting)))
    return { ...b, k: "due", label: "Due today", why: [c.onDay ? `${num(c.onDay)} sent so far, ${num(c.pending)} still to go.` : "Not sent yet today.", ...moved].join(" ") };
  const waiting = Math.max(c.pending, c.overdue) + (m?.waiting || 0);
  const stuck = c.overdue >= SEND_MONITOR.stuckMin;
  const onlyWelcome = c.welcome ? [`Only ${emails(c.welcome)} of the welcome step (first email after joining) went out.`] : [];
  const carried = c.carriedIn ? [`${emails(c.carriedIn)} sent this week ${c.carriedIn === 1 ? "was" : "were"} due in an earlier week and ${c.carriedIn === 1 ? "is" : "are"} counted in that week.`] : [];
  if (sent === 0) {
    // Emails still in a live campaign's queue long after they were due: Mautic's campaign job is not sending them.
    if (stuck) return { ...b, k: "stuck", label: "Stuck", why: [...stuckText(c), "Check the campaign job (cron) on the Mautic server.", ...moved, ...carried].join(" ") };
    if (waiting > 0) return { ...b, k: "pending", label: "Waiting", why: [`${emails(waiting)} due ${day} ${waiting === 1 ? "has" : "have"} not gone out yet.`, ...moved, ...carried].join(" ") };
    // Hardly any weekly email was due (e.g. the week a campaign was replaced: the new one starts with the welcome email and
    // its weekly emails begin a week later). Not a failure, as long as a published campaign is there to send the next ones.
    if (c.due != null && c.due < SEND_MONITOR.stuckMin && c.live !== false)
      return { ...b, k: "none", label: "Nothing due", why: [`${c.due ? `Only ${emails(c.due)}` : "No weekly emails"} ${c.due === 1 ? "was" : "were"} due in the week of ${nice(date, { month: "short", day: "numeric" })}.`, ...moved, ...onlyWelcome, ...carried].join(" ") };
    return { ...b, k: "missing", label: "Not Sent", why: [`No weekly emails due in the week of ${nice(date, { month: "short", day: "numeric" })} went out.`, ...moved, ...onlyWelcome, ...carried].join(" ") };
  }

  const parts: string[] = [];
  if (c.sent !== c.onDay) parts.push(`${num(c.onDay)} sent on ${day}, ${num(c.sent - c.onDay)} on other days this week.`);
  let lateLabel = "Sent Late";
  if (c.late > 0 && c.lateFirst) {
    const d1 = pacificDay(c.lateFirst), delay = daysBetween(date, d1), dL = c.lateLast ? pacificDay(c.lateLast) : d1;
    parts.push(`${num(c.late)} ${c.late === 1 ? "email was" : "emails were"} due ${day} but sent on ${DAYNAMES[weekday(d1)]} ${nice(d1, { month: "short", day: "numeric" })} (${plural(delay, "day")} late${dL > d1 ? `; the last on ${nice(dL, { month: "short", day: "numeric" })}` : ""}).`);
    // Rolling campaigns send each next email 7 days after the last one, so a late email moves the contact's later emails too.
    if (p.rolling) { lateLabel = "Out of Sequence"; parts.push(`Upcoming follow-up emails will now go out on ${DAYNAMES[weekday(d1)]}.`); }
  }
  if (c.lateOut) parts.push(`${emails(c.lateOut)} due this week went out in a later week (${dayRange(c.lateOutFirst, c.lateOutLast)}) and ${c.lateOut === 1 ? "is" : "are"} counted here.`);
  parts.push(...moved, ...carried);
  if (c.overdue > 0 && !stuck) parts.push(...stuckText(c));
  else if (c.pending > 0 && !stuck) parts.push(`${num(c.pending)} still waiting.`);
  const tail = c.welcome ? [`Plus ${num(c.welcome)} welcome ${c.welcome === 1 ? "email" : "emails"} (first email after joining), not counted here.`] : [];
  const lowText = change !== null && change < -SEND_MONITOR.dropAlertPercent
    ? `${Math.abs(change)}% fewer emails than ${prev!.partial ? "the same days last week" : "the last send"} (${num(prev!.count)}).` : "";

  if (stuck) return { ...b, k: "stuck", label: "Stuck", why: [...stuckText(c), "Check the campaign job (cron) on the Mautic server.", ...parts, ...tail].join(" ") };
  // Most of the week's emails still wait in the new campaign's queue (a campaign replaced during the week restarts each
  // contact's wait): the week is not done, whatever went out so far.
  if ((m?.waiting || 0) >= SEND_MONITOR.stuckMin && m!.waiting > sent)
    return { ...b, k: "pending", label: "Waiting", why: [`${emails(waiting)} due this week ${waiting === 1 ? "has" : "have"} not gone out yet.`, ...parts, ...tail].join(" ") };
  // Late share: emails due on the send day that went out on a later day, plus the replaced campaign's emails that went out later.
  const lateN = c.late + (m?.sent || 0), logged = c.logOnTime + lateN;
  if (logged > 0 && (lateN / logged) * 100 > SEND_MONITOR.latePercent) return { ...b, k: "late", label: lateLabel, why: [...parts, ...tail].join(" ") };
  if (lowText) return { ...b, k: "low", label: "Sent", why: [lowText, ...parts, ...tail].join(" ") };
  const why = [...parts, ...tail];
  return { ...b, k: "sent", label: "Sent", why: why.length ? why.join(" ") : undefined };
}
// This week's send day if it has passed or is today, else last week's.
export const lastScheduled = (p: Scheduled, today = todayStr()) => scheduledDates(p, today).filter((d) => d <= today).at(-1)!;
// Next send day: a send day still to come (or today's if it is still due). For rolling campaigns the next email Mautic
// has in its queue is used when it comes sooner, because those emails do not wait for the weekday.
export function nextSend(sends: Sends, p: Scheduled, nextQueued?: string | null, now = Date.now()) {
  const t = fmtDate(new Date(now));
  let d = t;
  for (let i = 0; i < 8; i++) { const c = addDays(t, i); if (weekday(c) === p.weekday && (c > t || statusFor(sends, p, c, now).k === "due")) { d = c; break; } }
  if (p.rolling && nextQueued) { const q = pacificDay(nextQueued); if (q >= t && q < d) return q; }
  return d;
}
// The latest scheduled send of each product (this week or last) that needs attention.
export const ALERT: Kind[] = ["missing", "pending", "stuck", "late", "low"];
// Alerts that mean contacts did not get their email (shown in red and counted on the sidebar badge).
export const isBad = (k: Kind) => k === "missing" || k === "pending" || k === "stuck";
export function issues(sends: Sends, ps: Scheduled[], now = Date.now()) {
  const t = fmtDate(new Date(now)), ws = weekStart(t);
  return ps.map((p) => { const d = lastScheduled(p, t); return { p, d, s: statusFor(sends, p, d, now) }; })
    .filter((x) => x.d && x.d >= addDays(ws, -7) && ALERT.includes(x.s.k));
}
export const instName = (k: string) => INSTANCES[k]?.label || k;

import { cacheGet, cacheSet, keepGet, keepSet } from "@/lib/cache";
import { INSTANCES } from "@/lib/instances";
import { count, mget, runPool, W } from "@/lib/mautic";
import { addDays, Cell, isSendStep, Moved, pacificDay, SCHEDULE, SEND_MONITOR, Scheduled, scheduledDates, Sends, todayStr, utcBounds, weekEnd, weekStart } from "@/lib/sendMonitor";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const LOG = "campaign_lead_event_log";
// Work asked for twice at the same time (the past weeks and the recent weeks are counted together) is done once.
const inflight = new Map<string, Promise<any>>();
function once<T>(k: string, f: () => Promise<T>): Promise<T> {
  if (!inflight.has(k)) inflight.set(k, f().finally(() => inflight.delete(k)));
  return inflight.get(k)!;
}
const utcText = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " ");
// weekly / welcome: comma-separated event ids of all the product's campaigns (sent emails are counted for all of them).
// waits: the weekly steps per campaign. A published campaign's waiting emails are "pending" or "stuck". Mautic never runs
// the queue of an unpublished (replaced) campaign again, so the emails it still had queued are followed contact by contact
// instead (see orphans), each in the week the old campaign had it due: the ones overdue when it was turned off (before) and
// the ones due later, which the new campaign usually sends at another time (it restarts every contact's 7-day wait).
// mail: the email each send step sends (to recognise the same email in the new campaign).
type Wait = { c: number; ev: string; off?: true; before?: string }; // off: campaign unpublished (before: when, if the audit log says)
// fam: every A/B variant (and translation) of those emails -> the step's email. A contact gets one of the variants,
// so "the same email" means the same family. Only loaded for products with a replaced campaign.
type Steps = { weekly: string; welcome: string; waits: Wait[]; mail: Record<string, string>; fam?: Record<string, string> };

// When a campaign was last unpublished (UTC text), from Mautic's audit log; null when the log does not say.
async function unpublishedAt(key: string, id: number): Promise<string | null> {
  const a = await mget(key, "stats/audit_log", { limit: 50, "order[0][col]": "date_added", "order[0][dir]": "DESC",
    "where[0][col]": "bundle", "where[0][expr]": "eq", "where[0][val]": "campaign", "where[1][col]": "object_id", "where[1][expr]": "eq", "where[1][val]": id });
  return ((a.stats || []) as any[]).find((r) => /isPublished";a:2:\{i:0;b:1;i:1;b:0;\}/.test(r.details))?.date_added ?? null;
}

// The email steps of a product's campaigns. The first email ("1 hour after the contact joins") is the welcome email:
// it goes out whenever a contact joins, on any day, so it is counted apart from the weekly send.
// Saved until the next Refresh, because campaign steps rarely change.
const steps = (key: string, p: Scheduled) => once(`steps|${key}|${p.id}`, () => loadSteps(key, p));
async function loadSteps(key: string, p: Scheduled): Promise<Steps> {
  const ck = `sends-steps6|${key}|${p.id}|${p.campaigns}`, hit = await cacheGet(ck);
  if (hit != null) return hit;
  const isWelcome = (v: any) => v.triggerMode === "interval" && ["h", "i"].includes(v.triggerIntervalUnit);
  const per = await Promise.all(p.campaigns.map(async (c) => {
    const [d, camp] = await Promise.all([mget(key, "campaigns/events", { limit: 1000, "where[0][col]": "campaign", "where[0][expr]": "eq", "where[0][val]": c }), mget(key, `campaigns/${c}`)]);
    const evs = (Object.values(d.events || {}) as any[]).filter(isSendStep);
    const off = !camp.campaign?.isPublished, before = off ? (await unpublishedAt(key, c)) ?? undefined : undefined;
    return { c, weekly: evs.filter((v) => !isWelcome(v)).map((v) => v.id), welcome: evs.filter(isWelcome).map((v) => v.id), off, before,
      mail: Object.fromEntries(evs.map((v) => [String(v.id), String(v.properties?.email ?? "")])) };
  }));
  const ids: Steps = { weekly: per.flatMap((x) => x.weekly).join(","), welcome: per.flatMap((x) => x.welcome).join(","),
    waits: per.filter((x) => x.weekly.length).map((x): Wait => ({ c: x.c, ev: x.weekly.join(","), ...(x.off ? { off: true } : {}), ...(x.before ? { before: x.before } : {}) })),
    mail: Object.assign({}, ...per.map((x) => x.mail)) };
  if (per.some((x) => x.off)) {
    const fam: Record<string, string> = {};
    await runPool([...new Set(Object.values(ids.mail).filter(Boolean))].map((id) => async () => {
      const e = (await mget(key, `emails/${id}`)).email || {};
      [id, e.variantParent?.id, e.translationParent?.id, ...(e.variantChildren || []).map((x: any) => x.id), ...(e.translationChildren || []).map((x: any) => x.id)]
        .filter(Boolean).forEach((x) => { fam[String(x)] ??= String(id); });
    }), 6);
    ids.fam = fam;
  }
  await cacheSet(ck, ids);
  return ids;
}
const live = (s: Steps) => s.waits.filter((g) => !g.off);
// The "still waiting" conditions for each published campaign of a product.
const waitWhere = (s: Steps, w: W[]) => live(s).map((g): W[] => [{ col: "event_id", expr: "in", val: g.ev }, ...w]);
const params = (where: W[]) => Object.fromEntries(where.flatMap((w, i) => [[`where[${i}][col]`, w.col], [`where[${i}][expr]`, w.expr], [`where[${i}][val]`, w.val]]));
const first = async (key: string, where: W[], col: string, dir: "ASC" | "DESC") =>
  (await mget(key, `stats/${LOG}`, { limit: 1, "order[0][col]": col, "order[0][dir]": dir, ...params(where) })).stats?.[0]?.[col] as string | undefined;
// Every row of a stats table that matches; null when there are more than max (then the caller falls back to counts).
async function rows(key: string, table: string, where: W[], order = "id", max = 20000): Promise<any[] | null> {
  const out: any[] = [];
  for (let start = 0; ; start += 1000) {
    const s: any[] = (await mget(key, `stats/${table}`, { limit: 1000, start, "order[0][col]": order, "order[0][dir]": "ASC", ...params(where) })).stats || [];
    out.push(...s);
    if (s.length < 1000) return out;
    if (out.length >= max) return null;
  }
}
const chunks = <T,>(a: T[], n = 200) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
// Emails of the given steps that Mautic actually sent between two times (UTC text, end not included).
const sentBetween = (key: string, ev: string, a: string, b: string) => !ev || a >= b ? Promise.resolve(0)
  : count(key, "email_stats", [{ col: "source", expr: "eq", val: "campaign.event" }, { col: "source_id", expr: "in", val: ev }, { col: "date_sent", expr: "gte", val: a }, { col: "date_sent", expr: "lt", val: b }]);
// For event-log rows: how many of their emails Mautic sent to the same contact from the same step, from a (up to b).
async function emailsFor(key: string, rs: any[], a: string, b?: string) {
  const byEvent = new Map<string, string[]>();
  rs.forEach((r) => byEvent.set(String(r.event_id), [...(byEvent.get(String(r.event_id)) || []), String(r.lead_id)]));
  const tasks = [...byEvent].flatMap(([ev, leads]) => chunks(leads).map((l) => () =>
    count(key, "email_stats", [{ col: "source", expr: "eq", val: "campaign.event" }, { col: "source_id", expr: "eq", val: ev },
      { col: "lead_id", expr: "in", val: l.join(",") }, { col: "date_sent", expr: "gte", val: a }, ...(b ? [{ col: "date_sent", expr: "lt", val: b }] : [])])));
  return Math.min(rs.length, (await runPool(tasks, 6)).reduce((x, y) => x + y, 0));
}

// Of the emails still listed as waiting (where), how many went out anyway: the contact got that step's email after the week started.
// Checked only up to 5,000 rows; above that the number is left unknown.
async function sentAnyway(key: string, where: W[], since: string): Promise<number | undefined> {
  const r = await rows(key, LOG, where, "id", 5000);
  return r ? emailsFor(key, r, since) : undefined;
}

// Emails a replaced (unpublished) campaign still had queued, each followed contact by
// contact: did the same email reach the contact later (and from which step), is it queued in the new campaign, or did
// the contact leave the new campaign? Saved for an hour (the answers change as the new campaign sends).
type Orphan = { lead: string; email: string; due: string; sent?: string; inE?: boolean; queued?: string; dnc?: boolean; left?: boolean; noEmail?: boolean };
const root = (s: Steps, id: unknown) => s.fam?.[String(id)] ?? String(id ?? "");
const dueWeek = (due: string) => utcBounds(weekStart(pacificDay(due)))[0]; // start of the week an email was due (UTC text)
// The orphans themselves (contact, email, due time). A replaced campaign no longer changes, so they are kept for good
// (a Refresh does not clear them); the key has the history window and the campaigns' state, so a change is counted again.
// Due from the start of the history window to the end of this week (from, to).
const orphanList = (key: string, p: Scheduled, s: Steps, from: string, to: string) => {
  const off = s.waits.filter((g) => g.off);
  return off.length ? once(`orph|${key}|${p.id}`, () => loadOrphans(key, s, off, `sends-orphans2|${key}|${p.id}|${from}|${to}|${JSON.stringify(s.waits)}`, from, to)) : Promise.resolve([] as Orphan[]);
};
async function loadOrphans(key: string, s: Steps, off: Wait[], ck: string, from: string, to: string): Promise<Orphan[]> {
  const hit = await keepGet(ck);
  if (hit != null) return hit;
  const raw = await Promise.all(off.map((g) => rows(key, LOG, [{ col: "event_id", expr: "in", val: g.ev }, { col: "is_scheduled", expr: "eq", val: 1 },
    { col: "trigger_date", expr: "gte", val: from }, { col: "trigger_date", expr: "lt", val: to }], "id", 40000)));
  if (raw.some((r) => r === null)) return [];
  const byKey = new Map<string, Orphan>();
  for (const r of raw.flat() as any[]) {
    const o: Orphan = { lead: String(r.lead_id), email: root(s, s.mail[String(r.event_id)]), due: r.trigger_date }, k = `${o.lead}|${o.email}`;
    if (o.email && (!byKey.has(k) || o.due < byKey.get(k)!.due)) byKey.set(k, o);
  }
  const list = [...byKey.values()];
  await keepSet(ck, list);
  return list;
}
// What became of each orphan; saved for an hour, because the answers change as the new campaign sends.
const resolve = (key: string, p: Scheduled, s: Steps, from: string, base: Orphan[]) =>
  base.length ? once(`res|${key}|${p.id}`, () => resolveNow(key, p, s, from, base)) : Promise.resolve([] as Orphan[]);
async function resolveNow(key: string, p: Scheduled, s: Steps, from: string, base: Orphan[]): Promise<Orphan[]> {
  const ck = `sends-orphans-done4|${key}|${p.id}|${from}|${Math.floor(Date.now() / 36e5)}`, hit = await cacheGet(ck);
  if (hit != null) return hit;
  const list = base.map((o) => ({ lead: o.lead, email: o.email, due: o.due }) as Orphan);
  const roots = new Set(list.map((o) => o.email));
  const mails = Object.keys(s.fam || {}).filter((x) => roots.has(root(s, x))).join(",") || [...roots].join(",");
  const E = new Set(s.weekly.split(","));
  const onEv = live(s).map((g) => g.ev).join(","), onIds = live(s).map((g) => g.c).join(",");
  const byLead = new Map<string, Orphan[]>(); list.forEach((o) => byLead.set(o.lead, [...(byLead.get(o.lead) || []), o]));
  await runPool(chunks([...byLead.keys()], 400).map((leads) => async () => {
    const ids = leads.join(",");
    const [st, lg, mem, dnc] = await Promise.all([
      rows(key, "email_stats", [{ col: "lead_id", expr: "in", val: ids }, { col: "email_id", expr: "in", val: mails }, { col: "date_sent", expr: "gte", val: from }], "id", 100000),
      onEv ? rows(key, LOG, [{ col: "lead_id", expr: "in", val: ids }, { col: "event_id", expr: "in", val: onEv }], "id", 100000) : [],
      onIds ? rows(key, "campaign_leads", [{ col: "campaign_id", expr: "in", val: onIds }, { col: "lead_id", expr: "in", val: ids }], "lead_id", 100000) : [],
      rows(key, "lead_donotcontact", [{ col: "lead_id", expr: "in", val: ids }, { col: "channel", expr: "eq", val: "email" }], "id", 100000)]);
    const inCampaign = new Set((mem || []).filter((x: any) => String(x.manually_removed) !== "1").map((x: any) => String(x.lead_id)));
    const isDnc = new Set((dnc || []).map((x: any) => String(x.lead_id)));
    for (const o of leads.flatMap((l) => byLead.get(l)!)) {
      // 1. the same email (any variant) reached the contact in the week it was due or later (the new campaign may send it
      //    a few hours before the old one would have: Timeclock 530 sent at 16:00 what 337 had queued for 18:00)
      const got = (st || []).filter((x: any) => String(x.lead_id) === o.lead && root(s, x.email_id) === o.email && x.date_sent >= dueWeek(o.due)).sort((a: any, b: any) => a.date_sent.localeCompare(b.date_sent))[0];
      if (got) { o.sent = got.date_sent; o.inE = got.source === "campaign.event" && E.has(String(got.source_id)); continue; }
      const mine = (lg || []).filter((x: any) => String(x.lead_id) === o.lead && root(s, s.mail[String(x.event_id)]) === o.email);
      // 2. queued for that email in the new campaign
      const qd = mine.filter((x: any) => String(x.is_scheduled) === "1").map((x: any) => x.trigger_date as string).sort()[0];
      if (qd) { o.queued = qd; continue; }
      // 3. unsubscribed or bounced: Mautic does not send to them
      if (isDnc.has(o.lead)) { o.dnc = true; continue; }
      // 4. no longer in the new campaign (left its segment): Mautic cancelled what it had queued
      if (!inCampaign.has(o.lead)) { o.left = true; continue; }
      // 5. the new campaign ran that step (on or after its time, not a cancelled entry) but no email was recorded
      if (mine.some((x: any) => String(x.is_scheduled) === "0" && (!x.trigger_date || x.date_triggered >= x.trigger_date))) o.noEmail = true;
    }
  }), 4);
  await cacheSet(ck, list);
  return list;
}
// Adds the replaced campaign's emails to the weeks they were due (and takes the ones that went out in another week
// through the product's campaigns out of that week).
function applyOrphans(out: Record<string, Cell>, p: Scheduled, list: Orphan[]) {
  const sendDay = (u: string) => addDays(weekStart(pacificDay(u)), (p.weekday + 6) % 7);
  const span = (m: any, f: string, v: string) => { if (!m[f + "First"] || v < m[f + "First"]) m[f + "First"] = v; if (!m[f + "Last"] || v > m[f + "Last"]) m[f + "Last"] = v; };
  for (const o of list) {
    const dk = sendDay(o.due), c = out[dk];
    const m: Moved | null = c ? (c.moved ||= { sent: 0, add: 0, waiting: 0, dnc: 0, left: 0, noEmail: 0, lost: 0 }) : null;
    if (o.sent) {
      const sk = sendDay(o.sent);
      // Went out in the week it was due: on time. A weekly step's email is already in that week's sent.
      if (sk === dk) { if (m && !o.inE) m.add++; continue; }
      if (m) { m.sent++; span(m, "sent", o.sent); m.add++; }
      if (o.inE && out[sk]) out[sk].carriedIn = (out[sk].carriedIn || 0) + 1;
    } else if (m) {
      if (o.queued) { m.waiting++; span(m, "waiting", o.queued); } else if (o.dnc) m.dnc++; else if (o.left) m.left++; else if (o.noEmail) m.noEmail++; else m.lost++;
    }
  }
}

// One product's week (Monday-Sunday), stored under its send day d. skip: contact|email pairs followed as orphans.
async function week(key: string, s: Steps, d: string, now: number, skip: Set<string>): Promise<Cell> {
  const [F, T] = utcBounds(d), [WF] = utcBounds(weekStart(d)), [, WT] = utcBounds(weekEnd(d));
  const nowT = utcText(now), cut = utcText(now - SEND_MONITOR.stuckAfterHours * 36e5), stuckEnd = cut < WT ? cut : WT;
  const ev: W = { col: "event_id", expr: "in", val: s.weekly }, due: W[] = [ev, { col: "trigger_date", expr: "gte", val: F }, { col: "trigger_date", expr: "lt", val: T }];
  const done: W[] = [...due, { col: "is_scheduled", expr: "eq", val: 0 }], lateW: W[] = [...done, { col: "date_triggered", expr: "gte", val: T }];
  // Emails due this week that Mautic sent after the week ended, and emails sent this week that were due before it.
  const outW: W[] = [ev, { col: "trigger_date", expr: "gte", val: WF }, { col: "trigger_date", expr: "lt", val: WT }, { col: "is_scheduled", expr: "eq", val: 0 }, { col: "date_triggered", expr: "gte", val: WT }];
  // (campaign + time sent first: that is the index Mautic can use; by step and due date alone it scans the whole history)
  const inW: W[] = [{ col: "campaign_id", expr: "in", val: s.waits.map((g) => g.c).join(",") }, { col: "date_triggered", expr: "gte", val: WF }, { col: "date_triggered", expr: "lt", val: WT },
    { col: "trigger_date", expr: "lt", val: WF }, ev, { col: "is_scheduled", expr: "eq", val: 0 }];
  // Still waiting in a published campaign, more than stuckAfterHours after it was due.
  const overW = waitWhere(s, [{ col: "is_scheduled", expr: "eq", val: 1 }, { col: "trigger_date", expr: "gte", val: WF }, { col: "trigger_date", expr: "lt", val: stuckEnd }]);
  const log = (w: W[]) => (s.weekly ? count(key, LOG, w) : Promise.resolve(0));
  const logSum = (ws: W[][]) => Promise.all(ws.map((w) => count(key, LOG, w))).then((a) => a.reduce((x, y) => x + y, 0));
  // A week still in progress is compared with the same days of the week before (up to this moment, a week earlier).
  const inProgress = WT > nowT, [PF] = utcBounds(addDays(weekStart(d), -7));
  // Due this week: every campaign's weekly steps (a replaced campaign's too: its queued emails are followed as orphans).
  const dueW = s.waits.map((g): W[] => [{ col: "event_id", expr: "in", val: g.ev }, { col: "trigger_date", expr: "gte", val: WF }, { col: "trigger_date", expr: "lt", val: WT }]);
  const [sent, onDay, welcome, logOnTime, late, pending, overdue, prevSpan, nOut, nIn, dueAll] = await Promise.all([
    sentBetween(key, s.weekly, WF, WT), sentBetween(key, s.weekly, F, T), sentBetween(key, s.welcome, WF, WT),
    log([...done, { col: "date_triggered", expr: "gte", val: F }, { col: "date_triggered", expr: "lt", val: T }]), log(lateW),
    logSum(waitWhere(s, [{ col: "trigger_date", expr: "gte", val: F }, { col: "trigger_date", expr: "lt", val: T }, { col: "is_scheduled", expr: "eq", val: 1 }])),
    stuckEnd > WF ? logSum(overW) : Promise.resolve(0),
    inProgress ? sentBetween(key, s.weekly, PF, utcText(now - 7 * 864e5)) : Promise.resolve(undefined),
    inProgress ? Promise.resolve(0) : log(outW), log(inW), logSum(dueW.filter((w) => String(w[2].val) > WF)),
  ]);
  const c: Cell = { sent, onDay, welcome, logOnTime, late, pending, overdue, due: dueAll, live: live(s).length > 0 };
  if (prevSpan !== undefined) c.prevSpan = prevSpan;
  // Rows of a contact|email followed as an orphan are left to orphans(), so each email is counted once.
  const own = (r: any[] | null) => r && r.filter((x) => !skip.has(`${x.lead_id}|${s.mail[String(x.event_id)]}`));
  const tasks: Promise<unknown>[] = [];
  if (late) tasks.push(Promise.all([first(key, lateW, "date_triggered", "ASC"), first(key, lateW, "date_triggered", "DESC")]).then(([a, b]) => { c.lateFirst = a; c.lateLast = b; }));
  if (nOut) tasks.push((async () => {
    const r = own(await rows(key, LOG, outW));
    c.lateOut = r ? await emailsFor(key, r, WT) : nOut;
    if (c.lateOut) [c.lateOutFirst, c.lateOutLast] = await Promise.all([first(key, outW, "date_triggered", "ASC"), first(key, outW, "date_triggered", "DESC")]);
  })());
  if (nIn) tasks.push((async () => { const r = own(await rows(key, LOG, inW)); c.carriedIn = r ? await emailsFor(key, r, WF, WT) : nIn; })());
  if (overdue) tasks.push(Promise.all(overW.map((w) => sentAnyway(key, w, WF))).then((n) => {
    if (n.every((x) => x !== undefined)) c.overdueSent = Math.min(overdue, (n as number[]).reduce((a, b) => a + b, 0));
  }));
  await Promise.all(tasks);
  if (!c.lateOut) delete c.lateOut;
  if (!c.carriedIn) delete c.carriedIn;
  return c;
}

async function sends(key: string, dates: (d: string) => boolean): Promise<Sends> {
  const ps = SCHEDULE.filter((p) => p.instance === key), now = Date.now();
  const ev = Object.fromEntries(await Promise.all(ps.map(async (p) => [p.id, await steps(key, p)])));
  // Orphans of the whole history window, so a week also learns about emails that went out in another week.
  const [from] = utcBounds(weekStart(scheduledDates(ps[0] || SCHEDULE[0])[0])), [, to] = utcBounds(weekEnd(todayStr()));
  const base: Record<string, Orphan[]> = Object.fromEntries(await Promise.all(ps.map(async (p) => [p.id, await orphanList(key, p, ev[p.id], from, to)])));
  const skip: Record<string, Set<string>> = Object.fromEntries(ps.map((p) => [p.id, new Set(base[p.id].map((o) => `${o.lead}|${o.email}`))]));
  const resolving = Promise.all(ps.map(async (p) => [p.id, await resolve(key, p, ev[p.id], from, base[p.id])] as const));
  const all = ps.flatMap((p) => scheduledDates(p).filter(dates).map((d) => ({ p, d })));
  // A week that ended more than a week ago with nothing still waiting no longer changes, so it is kept for good
  // (a Refresh does not clear it). The key includes the campaign steps, so a changed campaign is counted again.
  const old = addDays(todayStr(), -7);
  const c = await runPool(all.map(({ p, d }) => async () => {
    const s: Steps = ev[p.id];
    const kk = `sendweek3|${key}|${p.id}|${d}|${s.weekly}|${s.welcome}`, final = weekEnd(d) < old;
    if (final) { const hit = await keepGet(kk); if (hit) return hit as Cell; }
    const r = await week(key, s, d, now, skip[p.id]);
    if (final && !r.overdue && !r.pending) await keepSet(kk, r);
    return r;
  }), 4);
  const orph = Object.fromEntries(await resolving);
  const out: Sends = Object.fromEntries(ps.map((p) => [p.id, {}]));
  all.forEach(({ p, d }, i) => (out[p.id][d] = { ...c[i] })); // copies: the replaced campaign's emails are added below
  ps.forEach((p) => applyOrphans(out[p.id], p, orph[p.id]));
  return out;
}
// Next email each rolling product has in Mautic's queue (UTC text), for the "Next send" column.
async function queued(key: string) {
  const now = utcText(Date.now());
  const ps = SCHEDULE.filter((p) => p.instance === key && p.rolling);
  return Object.fromEntries(await Promise.all(ps.map(async (p) => {
    // Only published campaigns: an unpublished one never sends what it still has queued.
    const ev = live(await steps(key, p)).map((g) => g.ev).join(",");
    return [p.id, ev ? (await first(key, [{ col: "event_id", expr: "in", val: ev }, { col: "is_scheduled", expr: "eq", val: 1 }, { col: "trigger_date", expr: "gte", val: now }], "trigger_date", "ASC")) || null : null];
  })));
}

export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const key = q.get("instance") || "";
  if (!INSTANCES[key]) return Response.json({ error: "bad params" }, { status: 400 });
  const t = todayStr(), recent = addDays(weekStart(t), -7); // Monday of last week
  try {
    // Weeks before last week change little, so they are saved (until the next Refresh).
    // This week and last week are counted again every 10 minutes, because late, waiting and stuck emails can still go out.
    const fresh = !!q.get("refresh"), ck = `sends5|${key}|${t}`;
    // Both are counted at the same time (shared work is done once), to stay well inside Vercel's 60 s limit.
    const rk = `sends5-recent|${key}|${t}|${Math.floor(Date.now() / 6e5)}`;
    const pastHit: Sends | null = await cacheGet(ck, fresh); // a Refresh is recorded here, before anything is counted
    const [past, recentData] = await Promise.all([
      pastHit ? Promise.resolve(pastHit) : sends(key, (d) => d < recent).then(async (r) => { await cacheSet(ck, r); return r; }),
      (fresh ? Promise.resolve(null) : cacheGet(rk)).then(async (hit) => { if (hit) return hit; const r = await Promise.all([sends(key, (d) => d >= recent && d <= t), queued(key)]); await cacheSet(rk, r); return r; })]);
    const [now, next] = recentData as [Sends, Record<string, string | null>];
    const data = Object.fromEntries(Object.keys(past).map((p) => [p, { ...past[p], ...now[p] }]));
    return Response.json({ sends: data, next, today: t });
  } catch (e: any) {
    return Response.json({ error: `${INSTANCES[key].label}: ${e.message}` }, { status: 502 });
  }
}

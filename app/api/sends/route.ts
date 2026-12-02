import { cacheGet, cacheSet, keepGet, keepSet } from "@/lib/cache";
import { INSTANCES } from "@/lib/instances";
import { count, mget, runPool, W } from "@/lib/mautic";
import { addDays, Cell, isSendStep, SCHEDULE, SEND_MONITOR, Scheduled, scheduledDates, Sends, todayStr, utcBounds, weekEnd, weekStart } from "@/lib/sendMonitor";
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const LOG = "campaign_lead_event_log";
const utcText = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " ");
// weekly / welcome: comma-separated event ids of all the product's campaigns (sent emails are counted for all of them).
// waits: the weekly steps per campaign, for emails still listed as waiting. Mautic never runs the steps of an unpublished
// campaign, so a replaced campaign (for example Timeclock 337 -> 530) counts only the emails that were due before it was
// unpublished (before); the ones due later moved to the new campaign and are not stuck.
type Wait = { ev: string; off?: true; before?: string }; // off: campaign unpublished (before: when, if the audit log says)
type Steps = { weekly: string; welcome: string; waits: Wait[] };

// When a campaign was last unpublished (UTC text), from Mautic's audit log; null when the log does not say.
async function unpublishedAt(key: string, id: number): Promise<string | null> {
  const a = await mget(key, "stats/audit_log", { limit: 50, "order[0][col]": "date_added", "order[0][dir]": "DESC",
    "where[0][col]": "bundle", "where[0][expr]": "eq", "where[0][val]": "campaign", "where[1][col]": "object_id", "where[1][expr]": "eq", "where[1][val]": id });
  return ((a.stats || []) as any[]).find((r) => /isPublished";a:2:\{i:0;b:1;i:1;b:0;\}/.test(r.details))?.date_added ?? null;
}

// The email steps of a product's campaigns. The first email ("1 hour after the contact joins") is the welcome email:
// it goes out whenever a contact joins, on any day, so it is counted apart from the weekly send.
// Saved until the next Refresh, because campaign steps rarely change.
async function steps(key: string, p: Scheduled): Promise<Steps> {
  const ck = `sends-steps4|${key}|${p.id}|${p.campaigns}`, hit = await cacheGet(ck);
  if (hit != null) return hit;
  const isWelcome = (v: any) => v.triggerMode === "interval" && ["h", "i"].includes(v.triggerIntervalUnit);
  const per = await Promise.all(p.campaigns.map(async (c) => {
    const [d, camp] = await Promise.all([mget(key, "campaigns/events", { limit: 1000, "where[0][col]": "campaign", "where[0][expr]": "eq", "where[0][val]": c }), mget(key, `campaigns/${c}`)]);
    const evs = (Object.values(d.events || {}) as any[]).filter(isSendStep);
    const off = !camp.campaign?.isPublished, before = off ? (await unpublishedAt(key, c)) ?? undefined : undefined;
    return { weekly: evs.filter((v) => !isWelcome(v)).map((v) => v.id), welcome: evs.filter(isWelcome).map((v) => v.id), off, before };
  }));
  const ids: Steps = { weekly: per.flatMap((x) => x.weekly).join(","), welcome: per.flatMap((x) => x.welcome).join(","),
    waits: per.filter((x) => x.weekly.length).map((x): Wait => ({ ev: x.weekly.join(","), ...(x.off ? { off: true } : {}), ...(x.before ? { before: x.before } : {}) })) };
  await cacheSet(ck, ids);
  return ids;
}
// The "still waiting" conditions for each campaign of a product (see Steps.waits).
const waitWhere = (s: Steps, w: W[]) => s.waits.map((g): W[] => [{ col: "event_id", expr: "in", val: g.ev }, ...w, ...(g.before ? [{ col: "trigger_date", expr: "lt", val: g.before }] : [])]);
const first = async (key: string, where: W[], col: string, dir: "ASC" | "DESC") => {
  const p: Record<string, string | number> = { limit: 1, "order[0][col]": col, "order[0][dir]": dir };
  where.forEach((w, i) => { p[`where[${i}][col]`] = w.col; p[`where[${i}][expr]`] = w.expr; p[`where[${i}][val]`] = w.val; });
  return (await mget(key, `stats/${LOG}`, p)).stats?.[0]?.[col] as string | undefined;
};
// Emails of the given steps that Mautic actually sent between two times (UTC text, end not included).
const sentBetween = (key: string, ev: string, a: string, b: string) => !ev || a >= b ? Promise.resolve(0)
  : count(key, "email_stats", [{ col: "source", expr: "eq", val: "campaign.event" }, { col: "source_id", expr: "in", val: ev }, { col: "date_sent", expr: "gte", val: a }, { col: "date_sent", expr: "lt", val: b }]);

// Of the emails still listed as waiting (where), how many went out anyway: the contact got that step's email after the week started.
// Checked only up to 5,000 rows; above that the number is left unknown.
async function sentAnyway(key: string, where: W[], since: string): Promise<number | undefined> {
  const rows: any[] = [];
  for (let start = 0; ; start += 500) {
    const p: Record<string, string | number> = { limit: 500, start, "order[0][col]": "id", "order[0][dir]": "ASC" };
    where.forEach((w, i) => { p[`where[${i}][col]`] = w.col; p[`where[${i}][expr]`] = w.expr; p[`where[${i}][val]`] = w.val; });
    const s: any[] = (await mget(key, `stats/${LOG}`, p)).stats || [];
    rows.push(...s);
    if (s.length < 500) break;
    if (rows.length >= 5000) return undefined;
  }
  const byEvent = new Map<string, string[]>();
  rows.forEach((r) => byEvent.set(String(r.event_id), [...(byEvent.get(String(r.event_id)) || []), String(r.lead_id)]));
  const tasks = [...byEvent].flatMap(([ev, leads]) => Array.from({ length: Math.ceil(leads.length / 200) }, (_, i) => () =>
    count(key, "email_stats", [{ col: "source", expr: "eq", val: "campaign.event" }, { col: "source_id", expr: "eq", val: ev },
      { col: "lead_id", expr: "in", val: leads.slice(i * 200, i * 200 + 200).join(",") }, { col: "date_sent", expr: "gte", val: since }])));
  return Math.min(rows.length, (await runPool(tasks, 6)).reduce((a, b) => a + b, 0));
}

// One product's week (Monday-Sunday), stored under its send day d.
async function week(key: string, s: Steps, d: string, now: number): Promise<Cell> {
  const [F, T] = utcBounds(d), [WF] = utcBounds(weekStart(d)), [, WT] = utcBounds(weekEnd(d));
  const nowT = utcText(now), cut = utcText(now - SEND_MONITOR.stuckAfterHours * 36e5), stuckEnd = cut < WT ? cut : WT;
  const ev: W = { col: "event_id", expr: "in", val: s.weekly }, due: W[] = [ev, { col: "trigger_date", expr: "gte", val: F }, { col: "trigger_date", expr: "lt", val: T }];
  const done: W[] = [...due, { col: "is_scheduled", expr: "eq", val: 0 }], lateW: W[] = [...done, { col: "date_triggered", expr: "gte", val: T }];
  // Still waiting: counted per campaign, so a replaced (unpublished) campaign only counts what was due before it was turned off.
  const overW = waitWhere(s, [{ col: "is_scheduled", expr: "eq", val: 1 }, { col: "trigger_date", expr: "gte", val: WF }, { col: "trigger_date", expr: "lt", val: stuckEnd }]);
  const log = (w: W[]) => (s.weekly ? count(key, LOG, w) : Promise.resolve(0));
  const logSum = (ws: W[][]) => Promise.all(ws.map((w) => count(key, LOG, w))).then((a) => a.reduce((x, y) => x + y, 0));
  // A week still in progress is compared with the same days of the week before (up to this moment, a week earlier).
  const inProgress = WT > nowT, [PF] = utcBounds(addDays(weekStart(d), -7));
  const [sent, onDay, welcome, logOnTime, late, pending, overdue, prevSpan] = await Promise.all([
    sentBetween(key, s.weekly, WF, WT), sentBetween(key, s.weekly, F, T), sentBetween(key, s.welcome, WF, WT),
    log([...done, { col: "date_triggered", expr: "gte", val: F }, { col: "date_triggered", expr: "lt", val: T }]), log(lateW),
    logSum(waitWhere(s, [{ col: "trigger_date", expr: "gte", val: F }, { col: "trigger_date", expr: "lt", val: T }, { col: "is_scheduled", expr: "eq", val: 1 }])),
    stuckEnd > WF ? logSum(overW) : Promise.resolve(0),
    inProgress ? sentBetween(key, s.weekly, PF, utcText(now - 7 * 864e5)) : Promise.resolve(undefined),
  ]);
  const c: Cell = { sent, onDay, welcome, logOnTime, late, pending, overdue };
  if (prevSpan !== undefined) c.prevSpan = prevSpan;
  if (late) [c.lateFirst, c.lateLast] = await Promise.all([first(key, lateW, "date_triggered", "ASC"), first(key, lateW, "date_triggered", "DESC")]);
  if (overdue) {
    const n = await Promise.all(overW.map((w) => sentAnyway(key, w, WF)));
    if (n.every((x) => x !== undefined)) c.overdueSent = Math.min(overdue, (n as number[]).reduce((a, b) => a + b, 0));
  }
  return c;
}

async function sends(key: string, dates: (d: string) => boolean): Promise<Sends> {
  const ps = SCHEDULE.filter((p) => p.instance === key), now = Date.now();
  const ev = Object.fromEntries(await Promise.all(ps.map(async (p) => [p.id, await steps(key, p)])));
  const all = ps.flatMap((p) => scheduledDates(p).filter(dates).map((d) => ({ p, d })));
  // A week that ended more than a week ago with nothing still waiting no longer changes, so it is kept for good
  // (a Refresh does not clear it). The key includes the campaign steps, so a changed campaign is counted again.
  const old = addDays(todayStr(), -7);
  const c = await runPool(all.map(({ p, d }) => async () => {
    const s: Steps = ev[p.id];
    const kk = `sendweek|${key}|${p.id}|${d}|${s.weekly}|${s.welcome}`, final = weekEnd(d) < old;
    if (final) { const hit = await keepGet(kk); if (hit) return hit as Cell; }
    const r = await week(key, s, d, now);
    if (final && !r.overdue && !r.pending) await keepSet(kk, r);
    return r;
  }), 4);
  const out: Sends = Object.fromEntries(ps.map((p) => [p.id, {}]));
  all.forEach(({ p, d }, i) => (out[p.id][d] = c[i]));
  return out;
}
// Next email each rolling product has in Mautic's queue (UTC text), for the "Next send" column.
async function queued(key: string) {
  const now = utcText(Date.now());
  const ps = SCHEDULE.filter((p) => p.instance === key && p.rolling);
  return Object.fromEntries(await Promise.all(ps.map(async (p) => {
    // Only published campaigns: an unpublished one never sends what it still has queued.
    const ev = (await steps(key, p)).waits.filter((g) => !g.off).map((g) => g.ev).join(",");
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
    const fresh = !!q.get("refresh"), ck = `sends4|${key}|${t}`;
    let past: Sends | null = await cacheGet(ck, fresh);
    if (!past) { past = await sends(key, (d) => d < recent); await cacheSet(ck, past); }
    const rk = `sends4-recent|${key}|${t}|${Math.floor(Date.now() / 6e5)}`;
    let recentData = fresh ? null : await cacheGet(rk);
    if (!recentData) { recentData = await Promise.all([sends(key, (d) => d >= recent && d <= t), queued(key)]); await cacheSet(rk, recentData); }
    const [now, next] = recentData as [Sends, Record<string, string | null>];
    const data = Object.fromEntries(Object.keys(past).map((p) => [p, { ...past![p], ...now[p] }]));
    return Response.json({ sends: data, next, today: t });
  } catch (e: any) {
    return Response.json({ error: `${INSTANCES[key].label}: ${e.message}` }, { status: 502 });
  }
}

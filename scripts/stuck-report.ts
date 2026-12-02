// Lists every email the Send Monitor counts as stuck, one row per contact, so each one can be checked in Mautic:
//   npm run report:stuck        -> reports/stuck-emails-<date>.csv (open in Excel) and a summary per product and week
// Stuck = Mautic's campaign event log still lists the email as waiting more than SEND_MONITOR.stuckAfterHours after it was due.
// For each row the reason is worked out from Mautic itself:
//   Sent, not recorded        the contact did get this email (email_stats) but Mautic never marked the step done
//   Campaign unpublished      the campaign was unpublished before the email was due, so it will never go out
//   Removed from campaign     the contact left the campaign
//   Do not contact            the contact is unsubscribed / bounced for email
//   Not sent                  none of the above: the contact is in the published campaign and should have got it
import { mkdirSync, writeFileSync } from "node:fs";
import { INSTANCES } from "../lib/instances";
import { mget, runPool } from "../lib/mautic";
import { addDays, isSendStep, SCHEDULE, SEND_MONITOR, scheduledDates, utcBounds, weekStart } from "../lib/sendMonitor";

const LOG = "campaign_lead_event_log";
const params = (w: [string, string, string | number][]) => Object.fromEntries(w.flatMap(([c, e, v], i) => [[`where[${i}][col]`, c], [`where[${i}][expr]`, e], [`where[${i}][val]`, v]]));
async function rows(key: string, table: string, w: [string, string, string | number][], order = "id") {
  const out: any[] = [];
  for (let start = 0; ; start += 500) {
    const s: any[] = (await mget(key, `stats/${table}`, { limit: 500, start, "order[0][col]": order, "order[0][dir]": "ASC", ...params(w) })).stats || [];
    out.push(...s);
    if (s.length < 500) return out;
  }
}
const chunks = (ids: string[]) => Array.from({ length: Math.ceil(ids.length / 200) }, (_, i) => ids.slice(i * 200, i * 200 + 200).join(","));
const fmt = (utc: string, tz: string) => new Date(utc.replace(" ", "T") + "Z").toLocaleString("en-US", { timeZone: tz, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
const pacificDay = (utc: string) => new Intl.DateTimeFormat("en-CA", { timeZone: SEND_MONITOR.sendTimezone }).format(new Date(utc.replace(" ", "T") + "Z"));
const csv = (v: unknown) => { const s = String(v ?? ""); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };

// When a campaign was last unpublished (UTC text), from Mautic's audit log; null while it is published.
async function unpublishedAt(key: string, id: number, published: boolean) {
  if (published) return null;
  const a = await mget(key, "stats/audit_log", { limit: 50, "order[0][col]": "date_added", "order[0][dir]": "DESC", ...params([["bundle", "eq", "campaign"], ["object_id", "eq", id]]) });
  return ((a.stats || []) as any[]).find((r) => /isPublished";a:2:\{i:0;b:1;i:1;b:0;\}/.test(r.details))?.date_added as string ?? "unknown";
}

(async () => {
  const cut = new Date(Date.now() - SEND_MONITOR.stuckAfterHours * 36e5).toISOString().slice(0, 19).replace("T", " ");
  const out: string[][] = [["Product", "Instance", "Campaign", "Campaign status", "Step", "Email id", "Contact id", "Contact link", "Dashboard week (send day)", "Due (Pacific)", "Due (IST)", "Reason", "Email sent at (Pacific)"]];
  const summary: Record<string, Record<string, Record<string, number>>> = {};
  for (const p of SCHEDULE) {
    const key = p.instance, base = INSTANCES[key].url, from = utcBounds(weekStart(scheduledDates(p)[0]))[0];
    for (const camp of p.campaigns) {
      const c = (await mget(key, `campaigns/${camp}`)).campaign, off = await unpublishedAt(key, camp, !!c.isPublished);
      const steps = (Object.values((await mget(key, "campaigns/events", { limit: 1000, ...params([["campaign", "eq", camp]]) })).events || {}) as any[]).filter(isSendStep);
      const welcome = (v: any) => v.triggerMode === "interval" && ["h", "i"].includes(v.triggerIntervalUnit);
      const weekly = steps.filter((v) => !welcome(v)), byId = new Map(weekly.map((v) => [String(v.id), v]));
      if (!weekly.length) continue;
      const stuck = await rows(key, LOG, [["event_id", "in", weekly.map((v) => v.id).join(",")], ["is_scheduled", "eq", 1], ["trigger_date", "gte", from], ["trigger_date", "lt", cut]]);
      if (!stuck.length) continue;
      const leads = [...new Set(stuck.map((r) => String(r.lead_id)))];
      const [members, sent, dnc] = await Promise.all([
        runPool(chunks(leads).map((ids) => () => rows(key, "campaign_leads", [["campaign_id", "eq", camp], ["lead_id", "in", ids]], "lead_id")), 4),
        runPool(chunks(leads).map((ids) => () => rows(key, "email_stats", [["source", "eq", "campaign.event"], ["source_id", "in", weekly.map((v) => v.id).join(",")], ["lead_id", "in", ids], ["date_sent", "gte", from]])), 4),
        runPool(chunks(leads).map((ids) => () => rows(key, "lead_donotcontact", [["channel", "eq", "email"], ["lead_id", "in", ids]])), 4),
      ]).then((x) => x.map((l) => l.flat()));
      const member = new Map(members.map((m) => [String(m.lead_id), m])), blocked = new Set(dnc.map((d) => String(d.lead_id)));
      for (const r of stuck) {
        const v = byId.get(String(r.event_id))!, lead = String(r.lead_id);
        const got = sent.filter((s) => String(s.lead_id) === lead && String(s.source_id) === String(r.event_id) && s.date_sent >= r.trigger_date.slice(0, 10)).map((s) => s.date_sent).sort()[0];
        const m = member.get(lead);
        const reason = got ? "Sent, not recorded" : off && off !== "unknown" && off <= r.trigger_date ? "Campaign unpublished" : m && +m.manually_removed ? "Removed from campaign"
          : blocked.has(lead) ? "Do not contact" : "Not sent";
        const day = pacificDay(r.trigger_date), week = addDays(weekStart(day), (p.weekday + 6) % 7);
        out.push([p.name, INSTANCES[key].label, `${camp} ${c.name}`, c.isPublished ? "Published" : `Unpublished ${off ? fmt(off, SEND_MONITOR.sendTimezone) + " PT" : ""}`, v.name,
          String(v.properties?.email ?? v.channelId ?? ""), lead, `${base}/s/contacts/view/${lead}`, week, fmt(r.trigger_date, SEND_MONITOR.sendTimezone), fmt(r.trigger_date, SEND_MONITOR.timezone),
          reason, got ? fmt(got, SEND_MONITOR.sendTimezone) : ""]);
        ((summary[p.name] ||= {})[week] ||= {})[reason] = (summary[p.name][week][reason] || 0) + 1;
      }
    }
  }
  mkdirSync("reports", { recursive: true });
  const file = `reports/stuck-emails-${new Date().toISOString().slice(0, 10)}.csv`;
  writeFileSync(file, "﻿" + out.map((r) => r.map(csv).join(",")).join("\r\n"));
  console.log(`Stuck emails (still listed as waiting ${SEND_MONITOR.stuckAfterHours}+ hours after they were due), by Send Monitor week:\n`);
  for (const [prod, weeks] of Object.entries(summary)) for (const [w, r] of Object.entries(weeks).sort()) {
    const n = Object.values(r).reduce((a, b) => a + b, 0);
    console.log(`  ${prod.padEnd(11)} week of ${w}: ${String(n).padStart(5)}   ${Object.entries(r).map(([k, v]) => `${k} ${v}`).join(" · ")}`);
  }
  console.log(`\n${out.length - 1} rows written to ${file}`);
})().catch((e) => { console.error(e); process.exit(1); });

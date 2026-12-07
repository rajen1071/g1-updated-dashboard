// Live check of the Send Monitor against Mautic: npm run check:sends   (CHECK_WEEKS=8 to check every week shown)
// 1. Calls the real /api/sends route for each instance (cold, no saved answers) and times it against Vercel's 60 s limit.
// 2. Counts the same numbers again in Mautic another way (the week as 7 single days; the welcome step found by its order)
//    and reports every week where they differ.
// 3. Checks the rules every week must follow (on-day <= week, stuck-but-sent <= stuck, ...) and prints the status table.
// Exits with code 1 when something does not match.
import { GET } from "../app/api/sends/route";
import { INSTANCES } from "../lib/instances";
import { count, mget, runPool } from "../lib/mautic";
import { addDays, DAYNAMES, isSendStep, SCHEDULE, scheduledDates, Sends, statusFor, todayStr, total, utcBounds, weekStart } from "../lib/sendMonitor";

const WEEKS = Number(process.env.CHECK_WEEKS || 4);
const fails: string[] = [];
const check = (ok: boolean, msg: string) => { if (!ok) fails.push(msg); return ok; };
const sentIn = (key: string, ev: string, day: string) => {
  const [a, b] = utcBounds(day);
  return ev ? count(key, "email_stats", [{ col: "source", expr: "eq", val: "campaign.event" }, { col: "source_id", expr: "in", val: ev }, { col: "date_sent", expr: "gte", val: a }, { col: "date_sent", expr: "lt", val: b }]) : Promise.resolve(0);
};

(async () => {
  const t = todayStr();
  for (const key of [...new Set(SCHEDULE.map((p) => p.instance))]) {
    const t0 = Date.now();
    const res = await (await GET(new Request(`http://local/api/sends?instance=${key}&refresh=1`))).json();
    const secs = (Date.now() - t0) / 1000;
    console.log(`\n##### ${INSTANCES[key].label}: /api/sends answered in ${secs.toFixed(1)} s${secs > 50 ? "  <-- close to Vercel's 60 s limit" : ""}`);
    check(secs < 55, `${key}: /api/sends took ${secs.toFixed(1)} s`);
    if (!check(!res.error, `${key}: route error ${res.error}`)) { console.log("  ERROR", res.error); continue; }
    const sends: Sends = res.sends;

    for (const p of SCHEDULE.filter((x) => x.instance === key)) {
      // The campaign's email steps, read again: in each campaign, the step with the lowest order of each send type
      // ("Send email", "Send Distribution Email") is the welcome email.
      const evs = (await Promise.all(p.campaigns.map((c) => mget(key, "campaigns/events", { limit: 1000, "where[0][col]": "campaign", "where[0][expr]": "eq", "where[0][val]": c }))))
        .flatMap((d) => { const l = (Object.values(d.events || {}) as any[]).filter(isSendStep); return [...new Set(l.map((v) => v.type))].map((ty) => l.filter((v) => v.type === ty).sort((a, b) => a.order - b.order)); });
      const welcome = evs.map((l) => l[0]).filter((v) => v && v.triggerMode === "interval" && ["h", "i"].includes(v.triggerIntervalUnit));
      const weekly = evs.flat().filter((v) => !welcome.includes(v)).map((v) => v.id).join(","), wel = welcome.map((v) => v.id).join(",");
      console.log(`\n=== ${p.name}: campaigns ${p.campaigns.join(", ")}, send day ${DAYNAMES[p.weekday]}${p.rolling ? " (rolling)" : ""}; ${weekly.split(",").filter(Boolean).length} weekly steps, welcome step ${wel || "none"}`);
      console.log("  send day     status            sent  on day  other  welcome  waiting  stuck(not sent/unrecorded)   Mautic re-count (sent / on day / welcome)        | due-week total = sent - carriedIn + lateOut + moved; moved sent/waiting/dnc/left/noEmail/lost");
      const days = scheduledDates(p).slice(-WEEKS).filter((d) => d <= t);
      const recount = await runPool(days.map((d) => async () => {
        const week = Array.from({ length: 7 }, (_, i) => addDays(weekStart(d), i));
        const perDay = await Promise.all(week.map((x) => sentIn(key, weekly, x)));
        const welc = (await Promise.all(week.map((x) => sentIn(key, wel, x)))).reduce((a, b) => a + b, 0);
        return { sent: perDay.reduce((a, b) => a + b, 0), onDay: perDay[week.indexOf(d)], welcome: welc };
      }), 3);
      days.forEach((d, i) => {
        const c = sends[p.id]?.[d], r = recount[i], s = statusFor(sends, p, d);
        const where = `${p.name} ${d}`;
        if (!check(!!c, `${where}: missing from the route`)) return;
        // Week totals end at Sunday midnight; emails sent while this script runs can make "this week" differ by a few.
        const live = d >= weekStart(t), near = (a: number, b: number) => (live ? Math.abs(a - b) <= 25 : a === b);
        const ok = [check(near(c.sent, r.sent), `${where}: sent ${c.sent} but Mautic re-count ${r.sent}`),
          check(near(c.onDay, r.onDay), `${where}: on day ${c.onDay} but Mautic re-count ${r.onDay}`),
          check(near(c.welcome, r.welcome), `${where}: welcome ${c.welcome} but Mautic re-count ${r.welcome}`),
          check(c.onDay <= c.sent, `${where}: on day ${c.onDay} > week ${c.sent}`),
          check(c.overdueSent == null || c.overdueSent <= c.overdue, `${where}: stuck-but-sent ${c.overdueSent} > stuck ${c.overdue}`),
          check(c.prevSpan == null || d >= weekStart(t), `${where}: same-days comparison on a finished week`),
          check(s.k !== "unknown", `${where}: status unknown`)].every(Boolean);
        const stuck = c.overdue ? `${c.overdue} (${c.overdueSent == null ? "?" : c.overdue - c.overdueSent}/${c.overdueSent ?? "?"})` : "-";
        console.log(`  ${d}   ${s.label.padEnd(16)}${String(c.sent).padStart(6)}${String(c.onDay).padStart(8)}${String(c.sent - c.onDay).padStart(7)}${String(c.welcome).padStart(9)}${String(c.pending).padStart(9)}  ${stuck.padEnd(27)}  ${r.sent} / ${r.onDay} / ${r.welcome}  ${ok ? "ok" : "MISMATCH"}`.padEnd(150) + `| ${total(c)} = ${c.sent} - ${c.carriedIn || 0} + ${c.lateOut || 0} + ${c.moved?.add || 0}${c.moved ? `; moved ${c.moved.sent}/${c.moved.waiting}/${c.moved.dnc}/${c.moved.left}/${c.moved.noEmail}/${c.moved.lost}` : ""}`);
      });
    }
  }
  console.log(fails.length ? `\n${fails.length} problem(s):\n- ${fails.join("\n- ")}` : "\nEverything matches Mautic.");
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });

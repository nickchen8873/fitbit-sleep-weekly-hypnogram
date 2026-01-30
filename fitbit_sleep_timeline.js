import "dotenv/config";
import axios from "axios";
import { DateTime } from "luxon";
import fs from "fs";
import { spawnSync } from "child_process";


const FITBIT_ACCESS_TOKEN = process.env.FITBIT_ACCESS_TOKEN;
const START_DATE = normalizeDate(process.env.START_DATE);
const END_DATE   = normalizeDate(process.env.END_DATE);
const TZ = process.env.TZ || "Asia/Taipei";

// 23:00–12:00（跨日）
const WINDOW_START_HOUR = 23;
const WINDOW_END_HOUR = 12;

if (!FITBIT_ACCESS_TOKEN || !START_DATE || !END_DATE) {
  console.error("Missing env. Example:");
  console.error("FITBIT_ACCESS_TOKEN=... START_DATE=2025-12-09 END_DATE=2025-12-15 node fitbit_sleep_timeline.js");
  process.exit(1);
}

function normalizeDate(str) {
  // 只取 YYYY-MM-DD，防止任何時間或亂碼
  return new Date(str).toISOString().slice(0, 10);
}

function uniqSortedDateTimes(dateTimes) {
  const set = new Set(dateTimes.map((d) => d.toMillis()));
  return Array.from(set)
    .sort((a, b) => a - b)
    .map((ms) => DateTime.fromMillis(ms, { zone: TZ }));
}

function segToInterval(seg) {
  const start = DateTime.fromISO(seg.dateTime, { zone: TZ });
  const end = start.plus({ seconds: seg.seconds });
  return { start, end, level: seg.level };
}

function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && bStart < aEnd;
}

function clipInterval(intv, clipStart, clipEnd) {
  const start = intv.start < clipStart ? clipStart : intv.start;
  const end = intv.end > clipEnd ? clipEnd : intv.end;
  if (start >= end) return null;
  return { ...intv, start, end };
}

function findLevelAt(t, intervals) {
  for (const it of intervals) {
    if (t >= it.start && t < it.end) return it.level;
  }
  return null;
}

/**
 * 將 levels.data + levels.shortData 合成「不重疊」的最終分期段：
 * - 先切出所有邊界
 * - 每一小片用「shortData 優先」決定 level
 * - 再把相鄰同 level 合併
 */
function buildFinalStageSegments(levelsData, shortData) {
  const main = (levelsData || []).map(segToInterval);
  const short = (shortData || []).map(segToInterval);

  const boundaries = [];
  for (const it of main) {
    boundaries.push(it.start, it.end);
  }
  for (const it of short) {
    boundaries.push(it.start, it.end);
  }
  if (boundaries.length === 0) return [];

  const points = uniqSortedDateTimes(boundaries);

  const slices = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i];
    const b = points[i + 1];
    if (a >= b) continue;

    const mid = a.plus({ milliseconds: Math.floor(b.toMillis() - a.toMillis()) / 2 });

    // shortData（短暫 wake）優先覆蓋
    const level =
      findLevelAt(mid, short) ??
      findLevelAt(mid, main);

    if (!level) continue;

    slices.push({ start: a, end: b, level });
  }

  // 合併相鄰同 level
  const merged = [];
  for (const s of slices) {
    const last = merged[merged.length - 1];
    if (last && last.level === s.level && last.end.toMillis() === s.start.toMillis()) {
      last.end = s.end;
    } else {
      merged.push({ ...s });
    }
  }
  return merged;
}

function* eachDateInclusive(startDate, endDate) {
  let d = DateTime.fromISO(startDate, { zone: TZ }).startOf("day");
  const end = DateTime.fromISO(endDate, { zone: TZ }).startOf("day");
  while (d <= end) {
    yield d;
    d = d.plus({ days: 1 });
  }
}

function toHHmm(dt) {
  return dt.toFormat("HH:mm");
}

async function fetchSleepLogsByRange(startDate, endDate) {
  console.log("startDate =", startDate);
  console.log("endDate   =", endDate);
  const url = `https://api.fitbit.com/1.2/user/-/sleep/date/${startDate}/${endDate}.json`; // v1.2 date range 
  const res = await axios.get(url, {
    headers: {
      Authorization: `Bearer ${FITBIT_ACCESS_TOKEN}`, // Bearer token header 
      Accept: "application/json",
    },
  });
  return res.data;
}

function minutesBetween(a, b) {
  return (b.toMillis() - a.toMillis()) / 1000 / 60;
}

async function main() {
  const data = await fetchSleepLogsByRange(START_DATE, END_DATE);
  const logs = Array.isArray(data.sleep) ? data.sleep : [];

  // 只取主睡眠（你也可以改成保留 naps）
  const mainSleeps = logs.filter((x) => x?.isMainSleep);

  // 把每個 sleep log 先轉成「最終分期 segments」
  const logSegments = mainSleeps
    .map((log) => {
      const levels = log?.levels;
      const finalSegs = buildFinalStageSegments(levels?.data, levels?.shortData);
      return {
        logId: log.logId,
        dateOfSleep: log.dateOfSleep,
        startTime: log.startTime,
        endTime: log.endTime,
        segments: finalSegs, // {start,end,level}
      };
    })
    // 有些設備/情況可能沒有 stages，就會是空
    .filter((x) => x.segments.length > 0);

  const days = [];
  for (const dayStart of eachDateInclusive(START_DATE, END_DATE)) {
    const windowStart = dayStart.set({
      hour: WINDOW_START_HOUR,
      minute: 0,
      second: 0,
      millisecond: 0,
    });

    // 結束時間在「隔天中午」
    const windowEnd = dayStart
      .plus({ days: 1 })
      .set({
        hour: WINDOW_END_HOUR,
        minute: 0,
        second: 0,
        millisecond: 0,
    });

    // 收集所有 logs 中，落在這個視窗內的片段（因為睡眠可能跨日）
    const segs = [];
    for (const log of logSegments) {
      for (const s of log.segments) {
        if (!overlaps(s.start, s.end, windowStart, windowEnd)) continue;
        const clipped = clipInterval(s, windowStart, windowEnd);
        if (!clipped) continue;
        segs.push({
          start: clipped.start,
          end: clipped.end,
          stage: clipped.level, // wake/rem/light/deep
          logId: log.logId,
        });
      }
    }

    // 依時間排序 + 合併相鄰同 stage
    segs.sort((a, b) => a.start.toMillis() - b.start.toMillis());
    const merged = [];
    for (const s of segs) {
      const last = merged[merged.length - 1];
      if (last && last.stage === s.stage && last.end.toMillis() === s.start.toMillis()) {
        last.end = s.end;
      } else {
        merged.push({ ...s });
      }
    }

    const totals = { wake: 0, rem: 0, light: 0, deep: 0 };
    for (const s of merged) {
      const mins = minutesBetween(s.start, s.end);
      if (totals[s.stage] != null) totals[s.stage] += mins;
    }

    // 睡眠歸屬日：用 windowEnd 的日期（也就是隔天）
    const sleepDate = windowEnd.toFormat("yyyy-LL-dd");

    days.push({
      date: sleepDate,
      timezone: TZ,
      window: { start: "23:00", end: "12:00" },
      segments: merged.map((s) => ({
        start: toHHmm(s.start),
        end: toHHmm(s.end),
        stage: s.stage,
      })),
      totalsMinutes: Object.fromEntries(
        Object.entries(totals).map(([k, v]) => [k, Math.round(v)])
      ),
    });
  }

  const out = {
    source: "Fitbit Web API sleep v1.2 (Get Sleep Log by Date Range)",
    range: { startDate: START_DATE, endDate: END_DATE },
    timezone: TZ,
    window: { start: "23:00", end: "12:00" },
    days,
  };

  fs.writeFileSync("sleep_timeline_23-12.json", JSON.stringify(out, null, 2), "utf-8");
  console.log("Wrote: sleep_timeline_23-12.json");

    // 產生週 hypnogram 圖（PNG + PDF）
    const py = spawnSync("python", ["render_weekly_hypnogram.py"], { stdio: "inherit" });
    if (py.status !== 0) {
    console.warn("Hypnogram render failed. Make sure python + matplotlib are installed.");
    } else {
    console.log("Generated: weekly_hypnogram.png, weekly_hypnogram.pdf");
    }
}

main().catch((e) => {
  console.error(e?.response?.data || e);
  process.exit(1);
});

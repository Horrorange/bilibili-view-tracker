#!/usr/bin/env node
/**
 * Bilibili Video View & Engagement Tracker (GitHub Actions + Local)
 *
 * Usage:
 *   node track.mjs --once
 *   node track.mjs --bvid BV1HS24z2Eox --once
 */

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BVID = process.env.BVID || "BV1HS24z2Eox";
const DEFAULT_OUT_DIR = path.join(__dirname, "data");

const CSV_HEADER = [
  "timestamp",
  "unix_ts",
  "view",
  "view_delta",
  "view_per_min",
  "like",
  "coin",
  "favorite",
  "share",
  "danmaku",
  "reply",
  "online_total",
  "bvid",
  "title",
].join(",");

function extractBvid(input) {
  const match = String(input ?? "").match(/BV[0-9A-Za-z]+/);
  if (!match) throw new Error(`Invalid BVID or URL: ${input}`);
  return match[0];
}

function parseArgs(argv) {
  const opts = {
    bvid: extractBvid(DEFAULT_BVID),
    outDir: DEFAULT_OUT_DIR,
    updateReadme: true,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--bvid" && argv[i + 1]) {
      opts.bvid = extractBvid(argv[++i]);
    } else if (arg === "--out-dir" && argv[i + 1]) {
      opts.outDir = path.resolve(argv[++i]);
    } else if (arg === "--no-readme") {
      opts.updateReadme = false;
    }
  }
  return opts;
}

/** Always format as Asia/Shanghai (UTC+8) ISO-8601 regardless of runner timezone */
function formatShanghaiIso(date = new Date()) {
  const shanghaiMs = date.getTime() + 8 * 60 * 60 * 1000;
  const d = new Date(shanghaiMs);
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}+08:00`;
}

function csvEscape(value) {
  const str = value == null ? "" : String(value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

async function fetchJsonWithRetry(url, referer, retries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          Referer: referer,
          Origin: "https://www.bilibili.com",
          Accept: "application/json, text/plain, */*",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} ${response.statusText}`);
      }
      return await response.json();
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 1500 * 2 ** (attempt - 1)));
      }
    }
  }
  throw lastError;
}

async function fetchVideoStats(bvid, previousRecord = null) {
  const referer = `https://www.bilibili.com/video/${bvid}/`;
  const viewUrl = `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`;

  let data = null;
  let stat = null;

  try {
    const payload = await fetchJsonWithRetry(viewUrl, referer, 3);
    if (payload.code === 0 && payload.data?.stat) {
      data = payload.data;
      stat = data.stat;
    } else {
      throw new Error(`view API code=${payload.code}: ${payload.message ?? "unknown"}`);
    }
  } catch (viewErr) {
    // Fallback to lightweight archive/stat endpoint
    console.warn(`Primary view API failed (${viewErr.message}), trying archive/stat fallback...`);
    const fallbackUrl = `https://api.bilibili.com/x/web-interface/archive/stat?bvid=${encodeURIComponent(bvid)}`;
    const fallbackPayload = await fetchJsonWithRetry(fallbackUrl, referer, 3);
    if (fallbackPayload.code !== 0 || !fallbackPayload.data) {
      throw new Error(
        `Both Bilibili APIs failed. view: ${viewErr.message}; stat: code=${fallbackPayload.code} ${fallbackPayload.message ?? ""}`,
      );
    }
    stat = fallbackPayload.data;
    data = {
      bvid: stat.bvid ?? bvid,
      aid: stat.aid ?? previousRecord?.aid ?? null,
      cid: previousRecord?.cid ?? null,
      title: previousRecord?.title ?? "",
      owner: { name: previousRecord?.owner ?? "" },
      pubdate: previousRecord?.pubdate ?? null,
    };
  }

  let onlineTotal = "";
  const cid = data.cid ?? previousRecord?.cid;
  if (cid) {
    try {
      const onlineUrl = `https://api.bilibili.com/x/player/online/total?bvid=${encodeURIComponent(bvid)}&cid=${cid}`;
      const onlinePayload = await fetchJsonWithRetry(onlineUrl, referer, 2);
      if (onlinePayload.code === 0 && onlinePayload.data?.total != null) {
        onlineTotal = String(onlinePayload.data.total);
      }
    } catch {
      // Optional metric
    }
  }

  const now = new Date();
  return {
    timestamp: formatShanghaiIso(now),
    unix_ts: Math.floor(now.getTime() / 1000),
    bvid: data.bvid ?? bvid,
    aid: stat.aid ?? data.aid ?? null,
    cid: cid ?? null,
    title: data.title || previousRecord?.title || "",
    owner: data.owner?.name || previousRecord?.owner || "",
    pubdate: data.pubdate ?? previousRecord?.pubdate ?? null,
    view: Number(stat.view ?? 0),
    like: Number(stat.like ?? 0),
    coin: Number(stat.coin ?? 0),
    favorite: Number(stat.favorite ?? 0),
    share: Number(stat.share ?? 0),
    danmaku: Number(stat.danmaku ?? 0),
    reply: Number(stat.reply ?? 0),
    now_rank: Number(stat.now_rank ?? 0),
    his_rank: Number(stat.his_rank ?? 0),
    online_total: onlineTotal,
  };
}

async function readHistory(jsonlPath) {
  if (!existsSync(jsonlPath)) return [];
  const content = await readFile(jsonlPath, "utf8");
  const records = [];
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      records.push(JSON.parse(trimmed));
    } catch {
      // skip malformed line
    }
  }
  return records;
}

function buildReadme(summary, records) {
  const { video, latest, samplesCount, totalViewGain, firstSampleAt } = summary;
  const recent = [...records].reverse().slice(0, 40);

  const fmtTime = (iso) => (iso ? iso.replace("T", " ").replace("+08:00", "") : "-");
  const fmtDelta = (d, rate) => {
    if (d == null) return "首次";
    const sign = d >= 0 ? "+" : "";
    return rate != null ? `${sign}${d} (${rate}/min)` : `${sign}${d}`;
  };

  const rows = recent
    .map(
      (r) =>
        `| ${fmtTime(r.timestamp)} | **${r.view.toLocaleString("en-US")}** | ${fmtDelta(r.view_delta, r.view_per_min)} | ${r.like} | ${r.coin} | ${r.favorite} | ${r.share} | ${r.danmaku} | ${r.reply} | ${r.online_total || "-"} |`,
    )
    .join("\n");

  return `# Bilibili 播放量自动统计

- **视频标题**：[${video.title}](${video.url})
- **BV 号**：\`${video.bvid}\`
- **UP 主**：${video.owner}
- **发布时间**：${fmtTime(video.pubdate)} (UTC+8)
- **采集频率**：GitHub Actions 每 10 分钟自动采集一次（注：GitHub 定时调度可能存在数分钟波动）

## 最新数据（${fmtTime(latest.timestamp)}）

| 播放量 | 较上次变化 | 点赞 | 投币 | 收藏 | 转发 | 弹幕 | 评论 | 当前在线 |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **${latest.view.toLocaleString("en-US")}** | ${fmtDelta(latest.view_delta, latest.view_per_min)} | ${latest.like} | ${latest.coin} | ${latest.favorite} | ${latest.share} | ${latest.danmaku} | ${latest.reply} | ${latest.online_total || "-"} |

- **累计样本数**：${samplesCount} 次（始于 ${fmtTime(firstSampleAt)}）
- **追踪期间累计增长**：+${totalViewGain.toLocaleString("en-US")} 播放
- **完整数据导出**：[\`data/${video.bvid}.csv\`](data/${video.bvid}.csv) · [\`data/${video.bvid}.jsonl\`](data/${video.bvid}.jsonl) · [\`data/${video.bvid}.latest.json\`](data/${video.bvid}.latest.json)

## 最近记录（最新 40 条）

| 时间 (UTC+8) | 播放量 | 增量 (速率) | 点赞 | 投币 | 收藏 | 转发 | 弹幕 | 评论 | 在线 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
${rows}
`;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  await mkdir(opts.outDir, { recursive: true });

  const csvPath = path.join(opts.outDir, `${opts.bvid}.csv`);
  const jsonlPath = path.join(opts.outDir, `${opts.bvid}.jsonl`);
  const latestPath = path.join(opts.outDir, `${opts.bvid}.latest.json`);
  const readmePath = path.join(__dirname, "README.md");

  const history = await readHistory(jsonlPath);
  const first = history[0] ?? null;
  const last = history[history.length - 1] ?? null;

  const sample = await fetchVideoStats(opts.bvid, last);

  let viewDelta = null;
  let viewPerMin = null;
  if (last) {
    viewDelta = sample.view - Number(last.view ?? 0);
    const elapsedMin = (sample.unix_ts - Number(last.unix_ts ?? sample.unix_ts)) / 60;
    viewPerMin = elapsedMin > 0 ? Number((viewDelta / elapsedMin).toFixed(2)) : 0;
  }

  const record = {
    ...sample,
    view_delta: viewDelta,
    view_per_min: viewPerMin,
  };

  if (!existsSync(csvPath)) {
    await writeFile(csvPath, `\uFEFF${CSV_HEADER}\n`, "utf8");
  }
  const csvRow = [
    record.timestamp,
    record.unix_ts,
    record.view,
    record.view_delta ?? "",
    record.view_per_min ?? "",
    record.like,
    record.coin,
    record.favorite,
    record.share,
    record.danmaku,
    record.reply,
    record.online_total,
    record.bvid,
    record.title,
  ]
    .map(csvEscape)
    .join(",");
  await appendFile(csvPath, `${csvRow}\n`, "utf8");
  await appendFile(jsonlPath, `${JSON.stringify(record)}\n`, "utf8");

  const allRecords = [...history, record];
  const baseFirst = first ?? record;
  const summary = {
    video: {
      bvid: record.bvid,
      aid: record.aid,
      cid: record.cid,
      title: record.title,
      owner: record.owner,
      pubdate: record.pubdate ? formatShanghaiIso(new Date(record.pubdate * 1000)) : null,
      url: `https://www.bilibili.com/video/${record.bvid}/`,
    },
    samplesCount: allRecords.length,
    totalViewGain: record.view - Number(baseFirst.view ?? record.view),
    firstSampleAt: baseFirst.timestamp,
    latest: record,
  };
  await writeFile(latestPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");

  if (opts.updateReadme) {
    await writeFile(readmePath, buildReadme(summary, allRecords), "utf8");
  }

  const deltaText =
    viewDelta == null ? "首次记录" : `${viewDelta >= 0 ? "+" : ""}${viewDelta} (${viewPerMin}/min)`;
  console.log(
    `[${record.timestamp}] #${allRecords.length} 播放: ${record.view} (${deltaText}) | 赞: ${record.like} 币: ${record.coin} 藏: ${record.favorite} 转: ${record.share} 弹幕: ${record.danmaku} 评: ${record.reply} | 在线: ${record.online_total || "-"}`,
  );
}

main().catch((err) => {
  console.error(`[${formatShanghaiIso()}] Fatal error:`, err);
  process.exit(1);
});

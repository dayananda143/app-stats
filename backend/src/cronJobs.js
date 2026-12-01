const { exec } = require('child_process');
const fs = require('fs');
const parser = require('cron-parser');

const BACKUP_LOG = '/home/raspbi/backup.log';
const DUCKDNS_LOG = '/home/raspbi/duckdns/duck.log';

const LABEL_TO_KEY = {
  Portfolio: 'portfolio',
  Expenses: 'expenses',
  'App Stats': 'app-stats',
  'Money Matriz': 'moneymatriz',
  'Cooking Recipes': 'cooking-recipes',
  Tasks: 'tasks',
};

function labelFor(command) {
  const backupMatch = command.match(/backup-db\.sh\s+(\S+)/);
  if (backupMatch) return `Backup: ${backupMatch[1]}`;
  if (command.includes('duck.sh')) return 'DuckDNS IP update';
  return command.slice(0, 60);
}

// { key -> ISO timestamp } parsed from "<Label> backup complete: ..._YYYY-MM-DD_HH-MM..." lines
function readBackupLastRun() {
  const lastRun = {};
  try {
    const raw = fs.readFileSync(BACKUP_LOG, 'utf8');
    for (const line of raw.trim().split('\n')) {
      const m = line.match(/(Portfolio|Expenses|App Stats|Money Matriz|Cooking Recipes|Tasks) backup complete:.*?(\d{4}-\d{2}-\d{2})_(\d{2}-\d{2})/);
      if (!m) continue;
      const key = LABEL_TO_KEY[m[1]];
      if (key) lastRun[key] = new Date(`${m[2]}T${m[3].replace('-', ':')}:00`).toISOString();
    }
  } catch {}
  return lastRun;
}

function readDuckDnsStatus() {
  try {
    const stat = fs.statSync(DUCKDNS_LOG);
    const content = fs.readFileSync(DUCKDNS_LOG, 'utf8').trim();
    return { lastRun: stat.mtime.toISOString(), status: content === 'OK' ? 'ok' : 'error' };
  } catch {
    return { lastRun: null, status: 'unknown' };
  }
}

function parseCrontab() {
  return new Promise(resolve => {
    exec('crontab -l', (err, stdout) => {
      if (err) return resolve([]);
      const jobs = [];
      for (const line of stdout.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const m = trimmed.match(/^((?:\S+\s+){4}\S+)\s+(.+)$/);
        if (!m) continue;
        jobs.push({ schedule: m[1], command: m[2] });
      }
      resolve(jobs);
    });
  });
}

async function getSystemCronJobs() {
  const entries = await parseCrontab();
  const backupLastRun = readBackupLastRun();
  const duckStatus = readDuckDnsStatus();

  return entries.map(({ schedule, command }) => {
    let nextRun = null;
    try { nextRun = parser.parseExpression(schedule).next().toDate().toISOString(); } catch {}

    let lastRun = null, status = 'unknown';
    const backupMatch = command.match(/backup-db\.sh\s+(\S+)/);
    if (backupMatch) {
      lastRun = backupLastRun[backupMatch[1]] || null;
      status = lastRun ? 'ok' : 'unknown';
    } else if (command.includes('duck.sh')) {
      lastRun = duckStatus.lastRun;
      status = duckStatus.status;
    }

    return { label: labelFor(command), source: 'crontab', schedule, command, nextRun, lastRun, status };
  });
}

// In-app node-cron jobs — each backend logs its own run status to a local JSON file
// and exposes it at an internal (localhost-only) endpoint that we poll here.
const APP_CRON_ENDPOINTS = {
  'stock-portfolio': 'http://localhost:3001/api/internal/cron-status',
  'money-matriz':    'http://localhost:3003/api/internal/cron-status',
};

async function fetchAppCronJobs(source, url) {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 3000);
    const res = await fetch(url, { signal: controller.signal });
    clearTimeout(timeout);
    if (!res.ok) return [];
    const data = await res.json();
    return Object.entries(data).map(([label, info]) => ({
      label, source, schedule: null, nextRun: null,
      lastRun: info.lastRun || null, status: info.status || 'unknown',
      durationMs: info.durationMs ?? null, error: info.error || null,
    }));
  } catch {
    return [];
  }
}

async function getCronJobs() {
  const [system, ...appJobs] = await Promise.all([
    getSystemCronJobs(),
    ...Object.entries(APP_CRON_ENDPOINTS).map(([source, url]) => fetchAppCronJobs(source, url)),
  ]);
  return [...system, ...appJobs.flat()];
}

module.exports = { getCronJobs };

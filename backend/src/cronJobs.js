const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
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

const run = (cmd, args) => new Promise(resolve => {
  execFile(cmd, args, { maxBuffer: 16 * 1024 * 1024, timeout: 10000 }, (err, stdout) => resolve(err ? null : stdout));
});

const PERIODIC_DIRS = ['hourly', 'daily', 'weekly', 'monthly'];
// Same job, written differently: cron logs the command with surrounding whitespace preserved.
const norm = cmd => cmd.trim().replace(/\s+/g, ' ');

// Parse crontab text. withUser = system format (/etc/crontab, /etc/cron.d) with a user column.
function parseCronText(text, { withUser = false, defaultUser = null } = {}) {
  const jobs = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(trimmed)) continue; // VAR=value
    let schedule, rest;
    const at = trimmed.match(/^(@\w+)\s+(.+)$/);
    if (at) { [, schedule, rest] = at; }
    else {
      const m = trimmed.match(/^((?:\S+\s+){4}\S+)\s+(.+)$/);
      if (!m) continue;
      [, schedule, rest] = m;
    }
    let user = defaultUser, command = rest;
    if (withUser) {
      const u = rest.match(/^(\S+)\s+(.+)$/);
      if (!u) continue;
      [, user, command] = u;
    }
    jobs.push({ schedule, user, command: command.trim() });
  }
  return jobs;
}

async function readUserCrontab() {
  const out = await run('crontab', ['-l']);
  return out ? parseCronText(out, { defaultUser: os.userInfo().username }) : [];
}

function readSystemCrontabs() {
  const jobs = [];
  const files = ['/etc/crontab'];
  try {
    for (const f of fs.readdirSync('/etc/cron.d')) {
      if (!f.startsWith('.') && !f.includes('placeholder')) files.push(path.join('/etc/cron.d', f));
    }
  } catch {}
  for (const file of files) {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const j of parseCronText(text, { withUser: true })) jobs.push({ ...j, file });
  }
  return jobs;
}

// run-parts scripts in /etc/cron.{hourly,...}. Schedule comes from the /etc/crontab line that runs the dir.
function readPeriodicScripts(systemJobs) {
  const scripts = [];
  for (const period of PERIODIC_DIRS) {
    const dir = `/etc/cron.${period}`;
    let files;
    try { files = fs.readdirSync(dir); } catch { continue; }
    const parent = systemJobs.find(j => j.command.includes(`run-parts`) && j.command.includes(dir));
    for (const f of files.sort()) {
      // run-parts skips names with dots and non-executables
      if (f.startsWith('.') || f.includes('.') || f === 'placeholder') continue;
      try { fs.accessSync(path.join(dir, f), fs.constants.X_OK); } catch { continue; }
      scripts.push({ name: f, period, dir, parent });
    }
  }
  return scripts;
}

// Map "user\0normalized command" -> last ISO time it ran, from the cron journal (readable via adm group).
async function readCronJournal() {
  const args = ['-u', 'cron', '--since', '-35d', '-o', 'short-iso', '--no-pager', '-q'];
  // --grep needs journalctl built with pcre2; fall back to the full read if it isn't.
  const out = (await run('journalctl', [...args, '--grep', ' CMD '])) ?? (await run('journalctl', args));
  const lastRun = new Map();
  if (!out) return lastRun;
  for (const line of out.split('\n')) {
    const m = line.match(/^(\S+)\s+\S+\s+CRON\[\d+\]:\s+\((\S+)\)\s+CMD\s+\((.*)\)\s*$/);
    if (!m) continue;
    lastRun.set(`${m[2]}\0${norm(m[3])}`, new Date(m[1]).toISOString()); // later lines overwrite
  }
  return lastRun;
}

function nextRunFor(schedule) {
  if (!schedule || schedule.startsWith('@reboot')) return null;
  const expr = { '@yearly': '0 0 1 1 *', '@annually': '0 0 1 1 *', '@monthly': '0 0 1 * *', '@weekly': '0 0 * * 0', '@daily': '0 0 * * *', '@midnight': '0 0 * * *', '@hourly': '0 * * * *' }[schedule] || schedule;
  try { return parser.parseExpression(expr).next().toDate().toISOString(); } catch { return null; }
}

const usecToIso = us => (us && us > 0 ? new Date(Math.floor(us / 1000)).toISOString() : null);

async function readSystemdTimers() {
  const out = await run('systemctl', ['list-timers', '--all', '--output=json', '--no-pager']);
  let timers;
  try { timers = JSON.parse(out); } catch { return []; }
  const services = timers.map(t => t.activates).filter(Boolean);
  const state = {};
  if (services.length) {
    const show = await run('systemctl', ['show', ...services, '-p', 'Id,Result,ExecMainStatus,Description', '--no-pager']);
    for (const block of (show || '').split('\n\n')) {
      const props = Object.fromEntries(block.split('\n').filter(Boolean).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
      if (props.Id) state[props.Id] = props;
    }
  }
  return timers.map(t => {
    const s = state[t.activates] || {};
    const lastRun = usecToIso(t.last);
    let status = 'unknown';
    if (lastRun && s.Result) status = s.Result === 'success' && (s.ExecMainStatus ?? '0') === '0' ? 'ok' : 'error';
    return {
      label: s.Description || t.unit.replace(/\.timer$/, ''),
      source: 'systemd', kind: 'timer', user: 'root',
      schedule: null, command: t.activates, unit: t.unit,
      nextRun: usecToIso(t.next), lastRun, status,
      error: status === 'error' ? `${t.activates}: ${s.Result} (exit ${s.ExecMainStatus})` : null,
    };
  });
}

function labelForSystem(command, file) {
  const rp = command.match(/run-parts\b.*?\/etc\/cron\.(\w+)/);
  if (rp) return `Run cron.${rp[1]} scripts`;
  // "test -x foo || cmd args" / "command -v x >/dev/null && cmd args" -> "cmd args"
  const core = command.split(/\s*(?:&&|\|\|)\s*/).pop()
    .replace(/^(?:[A-Z_][A-Z0-9_]*=\S+\s+)+/, '')
    .replace(/^(\S+)/, (m) => path.basename(m));
  const label = core.slice(0, 60);
  return file && file !== '/etc/crontab' ? `${path.basename(file)}: ${label}` : label;
}

async function getSystemCronJobs() {
  const [userEntries, journal] = await Promise.all([readUserCrontab(), readCronJournal()]);
  const systemEntries = readSystemCrontabs();
  const periodic = readPeriodicScripts(systemEntries);
  const backupLastRun = readBackupLastRun();
  const duckStatus = readDuckDnsStatus();
  const seen = new Set();
  const fromLog = (user, command) => {
    const key = `${user}\0${norm(command)}`;
    seen.add(key);
    return journal.get(key) || null;
  };

  const mine = userEntries.map(({ schedule, user, command }) => {
    let lastRun = fromLog(user, command);
    let status = lastRun ? 'ran' : 'unknown';
    let error = null;
    const backupMatch = command.match(/backup-db\.sh\s+(\S+)/);
    if (backupMatch) {
      // backup.log only records successes: a cron run with no matching "complete" line failed.
      const ok = backupLastRun[backupMatch[1]] || null;
      if (ok && (!lastRun || new Date(ok) >= new Date(lastRun) - 60 * 60 * 1000)) status = 'ok';
      else if (lastRun) { status = 'error'; error = 'Ran but no "backup complete" line in backup.log'; }
      lastRun = lastRun || ok;
    } else if (command.includes('duck.sh')) {
      lastRun = lastRun || duckStatus.lastRun;
      status = duckStatus.status;
    }
    return { label: labelFor(command), source: 'crontab', kind: 'crontab', user, schedule, command, nextRun: nextRunFor(schedule), lastRun, status, error };
  });

  const system = systemEntries.map(({ schedule, user, command, file }) => {
    const lastRun = fromLog(user, command);
    return { label: labelForSystem(command, file), source: 'system-cron', kind: 'system', user, file, schedule, command, nextRun: nextRunFor(schedule), lastRun, status: lastRun ? 'ran' : 'unknown' };
  });

  const scripts = periodic.map(({ name, period, dir, parent }) => {
    const lastRun = parent ? journal.get(`${parent.user}\0${norm(parent.command)}`) || null : null;
    return { label: name, source: 'run-parts', kind: 'run-parts', user: 'root', period, schedule: parent ? parent.schedule : null, command: path.join(dir, name), nextRun: parent ? nextRunFor(parent.schedule) : null, lastRun, status: lastRun ? 'ran' : 'unknown' };
  });

  // Jobs cron ran that we couldn't read the definition of (e.g. root's own crontab, mode 0600).
  const unseen = [];
  for (const [key, lastRun] of journal) {
    if (seen.has(key)) continue;
    const [user, command] = key.split('\0');
    unseen.push({ label: command.slice(0, 60), source: 'cron-log', kind: 'log-only', user, schedule: null, command, nextRun: null, lastRun, status: 'ran' });
  }

  return [...mine, ...system, ...scripts, ...unseen];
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
      label, source, kind: 'app', schedule: null, nextRun: null,
      lastRun: info.lastRun || null, status: info.status || 'unknown',
      durationMs: info.durationMs ?? null, error: info.error || null,
    }));
  } catch {
    return [];
  }
}

let cache = { at: 0, data: null };
const CACHE_MS = 30 * 1000;

async function getCronJobs() {
  if (cache.data && Date.now() - cache.at < CACHE_MS) return cache.data;
  const [system, timers, ...appJobs] = await Promise.all([
    getSystemCronJobs(),
    readSystemdTimers(),
    ...Object.entries(APP_CRON_ENDPOINTS).map(([source, url]) => fetchAppCronJobs(source, url)),
  ]);
  const data = [...system, ...timers, ...appJobs.flat()];
  cache = { at: Date.now(), data };
  return data;
}

module.exports = { getCronJobs };

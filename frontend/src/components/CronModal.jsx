import { useEffect, useState } from 'react';

export default function CronModal({ token, onClose }) {
  const [jobs, setJobs] = useState(null);
  const [error, setError] = useState(null);
  const [filter, setFilter] = useState('all');
  const [expanded, setExpanded] = useState(null);

  useEffect(() => {
    fetch('/api/cron/jobs', { headers: { Authorization: `Bearer ${token}` } })
      .then(r => r.json().then(d => { if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`); return d; }))
      .then(setJobs)
      .catch(e => setError(e.message));
  }, [token]);

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 p-0 sm:p-4">
      <div className="bg-white dark:bg-slate-800 rounded-t-2xl sm:rounded-2xl shadow-xl w-full sm:max-w-2xl max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100 dark:border-slate-700 shrink-0">
          <div>
            <h2 className="text-base font-semibold text-slate-900 dark:text-white">Cron Jobs</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">{jobs ? `${jobs.length} jobs · ` : ''}crontabs, periodic scripts, systemd timers &amp; app schedulers</p>
          </div>
          <button onClick={onClose} className="w-8 h-8 flex items-center justify-center rounded-lg text-slate-500 dark:text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 transition-colors">
            <svg xmlns="http://www.w3.org/2000/svg" className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" /></svg>
          </button>
        </div>

        <div className="flex gap-1 px-4 pt-3 shrink-0">
          {FILTERS.map(([key, label]) => (
            <button key={key} onClick={() => setFilter(key)}
              className={`px-3 py-1 rounded-lg text-xs font-medium transition-colors ${filter === key ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900' : 'text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-700'}`}>
              {label}
            </button>
          ))}
        </div>

        <div className="overflow-y-auto flex-1 p-4 space-y-4">
          {error && <p className="text-sm text-red-500">{error}</p>}
          {!jobs && !error && <p className="text-sm text-slate-400">Loading…</p>}
          {jobs && jobs.length === 0 && <p className="text-sm text-slate-400">No cron jobs found.</p>}

          {jobs && groupBySource(jobs.filter(j => matchesFilter(j, filter))).map(([source, sourceJobs]) => (
            <div key={source}>
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-400 dark:text-slate-500 mb-1.5">{sourceLabel(source)}</p>
              <div className="space-y-2">
                {sourceJobs.map((j, i) => {
                  const id = `${source}:${i}`;
                  const open = expanded === id;
                  return (
                  <div key={i} onClick={() => j.command && setExpanded(open ? null : id)}
                    className={`flex items-start gap-3 p-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/40 ${j.command ? 'cursor-pointer' : ''}`}>
                    <StatusDot status={j.status} />
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-medium text-slate-900 dark:text-white truncate">{j.label}</p>
                      <div className="flex flex-wrap items-center gap-x-2 mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                        {j.schedule && <span className="font-mono">{j.schedule}</span>}
                        {j.user && <span className="px-1.5 rounded bg-slate-200/70 dark:bg-slate-700 text-[11px]">{j.user}</span>}
                        {j.file && <span className="font-mono text-[11px] text-slate-400 dark:text-slate-500">{j.file}</span>}
                      </div>
                      <div className="flex flex-wrap gap-x-4 mt-1 text-xs text-slate-400 dark:text-slate-500">
                        <span>Last: {fmtTs(j.lastRun)}</span>
                        {j.nextRun && <span>Next: {fmtTs(j.nextRun)}</span>}
                        {j.durationMs != null && <span>{j.durationMs}ms</span>}
                      </div>
                      {open && j.command && <p className="text-xs font-mono text-slate-600 dark:text-slate-300 mt-2 p-2 rounded-lg bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 break-all">{j.command}</p>}
                      {j.error && <p className="text-xs text-red-500 mt-1 truncate" title={j.error}>{j.error}</p>}
                    </div>
                    <StatusBadge status={j.status} />
                  </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

const SOURCE_LABELS = {
  crontab: 'My Crontab',
  'system-cron': 'System Cron · /etc/crontab & /etc/cron.d',
  'run-parts': 'Periodic Scripts · /etc/cron.hourly/daily/weekly/monthly',
  systemd: 'systemd Timers',
  'cron-log': 'Seen in cron log · definition not readable',
  'stock-portfolio': 'Stock Portfolio',
  'money-matriz': 'Money Matriz',
};

const FILTERS = [['all', 'All'], ['mine', 'Mine'], ['system', 'System']];
const SYSTEM_SOURCES = new Set(['system-cron', 'run-parts', 'systemd', 'cron-log']);

function matchesFilter(job, filter) {
  if (filter === 'all') return true;
  return filter === 'system' ? SYSTEM_SOURCES.has(job.source) : !SYSTEM_SOURCES.has(job.source);
}

function sourceLabel(source) { return SOURCE_LABELS[source] || source; }

function groupBySource(jobs) {
  const order = ['crontab', 'stock-portfolio', 'money-matriz', 'system-cron', 'run-parts', 'systemd', 'cron-log'];
  const rank = s => (order.includes(s) ? order.indexOf(s) : order.length);
  const groups = new Map();
  for (const j of jobs) {
    if (!groups.has(j.source)) groups.set(j.source, []);
    groups.get(j.source).push(j);
  }
  return [...groups.entries()].sort((a, b) => rank(a[0]) - rank(b[0]));
}

function fmtTs(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true });
}

function StatusDot({ status }) {
  const color = status === 'ok' ? 'bg-emerald-500' : status === 'error' ? 'bg-red-500' : status === 'ran' ? 'bg-sky-500' : 'bg-slate-400';
  return <span className={`w-2 h-2 rounded-full mt-1.5 shrink-0 ${color}`} />;
}

function StatusBadge({ status }) {
  if (status === 'ok') return <span className="text-emerald-500 text-xs font-medium shrink-0">✓ OK</span>;
  if (status === 'error') return <span className="text-red-500 text-xs font-medium shrink-0">✗ Failed</span>;
  if (status === 'ran') return <span className="text-sky-500 text-xs font-medium shrink-0" title="Cron started it; exit status isn't recorded">Ran</span>;
  return <span className="text-slate-400 text-xs font-medium shrink-0">Untracked</span>;
}

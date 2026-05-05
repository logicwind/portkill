#!/usr/bin/env node
// portkill — list listening ports grouped by app/cwd, interactively kill groups
// Usage:
//   portkill              # interactive: list + select + confirm + kill (SIGTERM)
//   portkill -9           # use SIGKILL
//   portkill --list       # just list, don't prompt
//   portkill --json       # machine-readable list
//   portkill --filter X   # only show groups whose command/cwd contains X
//   portkill 1,3          # non-interactive: kill groups 1 and 3 (still confirms)
//   portkill 1,3 -y       # skip confirmation
//
// Grouping key: (command + cwd). Two `node` processes running from
// /Users/me/dev/api collapse into one row; one from /Users/me/dev/web is separate.

const { execSync } = require('child_process');
const readline = require('readline');

const c = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m',
  blue: '\x1b[34m', magenta: '\x1b[35m', cyan: '\x1b[36m', gray: '\x1b[90m',
};

function sh(cmd) {
  try { return execSync(cmd, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }); }
  catch (e) { return e.stdout || ''; }
}

function getListeningPorts() {
  const out = sh('lsof -nP -iTCP -sTCP:LISTEN');
  const lines = out.split('\n').slice(1).filter(Boolean);
  const entries = [];
  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length < 9) continue;
    const command = parts[0];
    const pid = parts[1];
    const user = parts[2];
    const type = parts[4]; // IPv4 / IPv6
    const name = parts.slice(8).join(' ');
    const m = name.match(/:(\d+)\s*\(LISTEN\)/);
    if (!m) continue;
    const port = parseInt(m[1], 10);
    // Strip "(LISTEN)" and the trailing :port; what's left is the host (may be * or [::1])
    const host = name.replace(/\s*\(LISTEN\)\s*$/, '').replace(/:\d+$/, '') || '*';
    entries.push({ command, pid, user, type, port, host });
  }
  return entries;
}

const cwdCache = new Map();
function getCwd(pid) {
  if (cwdCache.has(pid)) return cwdCache.get(pid);
  const out = sh(`lsof -a -p ${pid} -d cwd -Fn 2>/dev/null`);
  const m = out.match(/^n(.+)$/m);
  const v = m ? m[1] : '';
  cwdCache.set(pid, v);
  return v;
}

const cmdCache = new Map();
function getCmdline(pid) {
  if (cmdCache.has(pid)) return cmdCache.get(pid);
  const out = sh(`ps -o command= -p ${pid} 2>/dev/null`).trim();
  cmdCache.set(pid, out);
  return out;
}

function groupEntries(entries) {
  const enriched = entries.map(e => ({
    ...e,
    cwd: getCwd(e.pid),
    cmdline: getCmdline(e.pid),
  }));
  // Group by command + cwd. Distinct PIDs aggregate into one group.
  const groups = new Map();
  for (const e of enriched) {
    const key = `${e.command}|${e.cwd}`;
    if (!groups.has(key)) {
      groups.set(key, { command: e.command, cwd: e.cwd, pids: new Map(), bindings: new Map() });
    }
    const g = groups.get(key);
    if (!g.pids.has(e.pid)) g.pids.set(e.pid, { pid: e.pid, ports: new Set(), cmdline: e.cmdline });
    g.pids.get(e.pid).ports.add(e.port);
    if (!g.bindings.has(e.port)) g.bindings.set(e.port, []);
    // Dedup (host,type) pairs per port within the group
    const arr = g.bindings.get(e.port);
    if (!arr.some(b => b.host === e.host && b.type === e.type)) {
      arr.push({ host: e.host, type: e.type });
    }
  }
  return Array.from(groups.values()).map(g => ({
    command: g.command,
    cwd: g.cwd,
    procs: Array.from(g.pids.values()).map(p => ({ ...p, ports: [...p.ports].sort((a,b)=>a-b) })),
    bindings: Object.fromEntries(g.bindings), // { [port]: [{host, type}, ...] }
  }));
}

function buildPortIndex(groups) {
  // port -> [groupIdx, ...]
  const idx = new Map();
  groups.forEach((g, i) => {
    for (const port of Object.keys(g.bindings)) {
      const p = +port;
      if (!idx.has(p)) idx.set(p, []);
      idx.get(p).push(i);
    }
  });
  return idx;
}

function fmtBinding(b) {
  const v = b.type === 'IPv6' ? 'v6' : 'v4';
  return `${b.host} (${v})`;
}

function bindingsConflict(aList, bList) {
  // True conflict = same (host,type) bound by both. Different host or type = "shared port" only.
  for (const a of aList) for (const b of bList) {
    if (a.host === b.host && a.type === b.type) return true;
  }
  return false;
}

function shortenPath(p, max = 60) {
  if (!p) return '(unknown)';
  if (p.length <= max) return p;
  return '…' + p.slice(p.length - max + 1);
}

function homeify(p) {
  const home = process.env.HOME;
  if (home && p && p.startsWith(home)) return '~' + p.slice(home.length);
  return p;
}

function render(groups, portIndex) {
  const w = (process.stdout.columns || 100);
  const bar = c.dim + '─'.repeat(Math.min(w, 100)) + c.reset;
  console.log();
  console.log(`${c.bold}${c.cyan}LISTENING PORTS${c.reset}  ${c.dim}(grouped by command + working dir)${c.reset}`);
  console.log(bar);
  groups.forEach((g, i) => {
    const allPorts = [...new Set(g.procs.flatMap(p => p.ports))].sort((a,b)=>a-b);
    const pidList = g.procs.map(p => p.pid).join(', ');
    const procWord = g.procs.length === 1 ? 'process' : 'processes';
    const idx = `${c.bold}${c.yellow}[${String(i + 1).padStart(2)}]${c.reset}`;
    const cwdStr = g.cwd ? c.cyan + shortenPath(homeify(g.cwd)) + c.reset : c.dim + '(no cwd)' + c.reset;
    console.log(`${idx} ${c.bold}${g.command}${c.reset}  ${c.dim}—${c.reset} ${cwdStr}  ${c.dim}(${g.procs.length} ${procWord})${c.reset}`);
    console.log(`     ${c.dim}ports:${c.reset} ${c.green}${allPorts.join(', ')}${c.reset}    ${c.dim}pids:${c.reset} ${pidList}`);
    const sample = (g.procs[0].cmdline || '').slice(0, Math.min(w - 12, 140));
    if (sample) console.log(`     ${c.gray}${sample}${c.reset}`);

    // Duplicate-port warnings
    if (portIndex) {
      for (const port of allPorts) {
        const others = (portIndex.get(port) || []).filter(j => j !== i);
        if (others.length === 0) continue;
        const my = (g.bindings[port] || []).map(fmtBinding).join(', ');
        const otherDescs = others.map(j => {
          const ob = (groups[j].bindings[port] || []).map(fmtBinding).join(', ');
          const conflict = bindingsConflict(g.bindings[port] || [], groups[j].bindings[port] || []);
          const tag = conflict ? `${c.red}CONFLICT${c.reset}` : `shared`;
          return `[${j + 1}] ${ob} ${c.dim}(${tag})${c.reset}`;
        }).join('  ');
        console.log(`     ${c.yellow}⚠${c.reset} port ${c.yellow}${port}${c.reset} ${c.dim}here:${c.reset} ${my}  ${c.dim}also in${c.reset} ${otherDescs}`);
      }
    }
  });
  console.log(bar);
}

function parseSelection(input, max) {
  const tokens = String(input).split(/[,\s]+/).filter(Boolean);
  const indices = new Set();
  for (const t of tokens) {
    if (/^(all|\*)$/i.test(t)) { for (let i=0;i<max;i++) indices.add(i); continue; }
    const range = t.match(/^(\d+)-(\d+)$/);
    if (range) {
      const a = +range[1], b = +range[2];
      for (let i = Math.min(a,b); i <= Math.max(a,b); i++) if (i>=1 && i<=max) indices.add(i-1);
    } else if (/^\d+$/.test(t)) {
      const i = +t; if (i>=1 && i<=max) indices.add(i-1);
    }
  }
  return [...indices].sort((a,b)=>a-b);
}

function killGroups(groups, indices, force) {
  const pids = new Set();
  for (const i of indices) for (const p of groups[i].procs) pids.add(p.pid);
  const flag = force ? '-9' : '-15';
  let ok = 0, fail = 0;
  for (const pid of pids) {
    try { execSync(`kill ${flag} ${pid}`); ok++; console.log(`  ${c.green}✓${c.reset} killed ${pid} ${c.dim}(${flag})${c.reset}`); }
    catch (e) { fail++; console.log(`  ${c.red}✗${c.reset} failed ${pid}: ${e.message.split('\n')[0]}`); }
  }
  console.log(`${c.dim}done — ${ok} killed, ${fail} failed${c.reset}`);
}

function parseArgs(argv) {
  const args = { force: false, list: false, json: false, yes: false, filter: '', selection: '' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-9' || a === '--force') args.force = true;
    else if (a === '-l' || a === '--list') args.list = true;
    else if (a === '--json') args.json = true;
    else if (a === '-y' || a === '--yes') args.yes = true;
    else if (a === '-f' || a === '--filter') args.filter = argv[++i] || '';
    else if (a === '-h' || a === '--help') { printHelp(); process.exit(0); }
    else if (a === '-v' || a === '--version') { printVersion(); process.exit(0); }
    else if (/^[\d,\-\s]+$/.test(a) || /^all$/i.test(a)) args.selection = (args.selection ? args.selection + ',' : '') + a;
  }
  return args;
}

function printVersion() {
  try {
    const pkg = require('./package.json');
    console.log(pkg.version);
  } catch { console.log('unknown'); }
}

function printHelp() {
  console.log(`portkill — list & kill listening ports, grouped by app/cwd

usage:
  portkill                interactive list + select + kill (SIGTERM)
  portkill -9             use SIGKILL
  portkill --list         list only, no prompt
  portkill --json         machine-readable JSON
  portkill -f node        filter groups containing "node"
  portkill 1,3            preselect groups 1 and 3 (still confirms)
  portkill 1-3 -y -9      kill groups 1..3, no confirm, force
  portkill all -y         kill everything (careful)
`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  process.stdout.write(`${c.dim}scanning…${c.reset}`);
  const entries = getListeningPorts();
  process.stdout.write('\r\x1b[2K');

  if (entries.length === 0) {
    console.log(`${c.yellow}No listening ports found.${c.reset}`);
    return;
  }
  let groups = groupEntries(entries);

  if (args.filter) {
    const f = args.filter.toLowerCase();
    groups = groups.filter(g =>
      g.command.toLowerCase().includes(f) ||
      (g.cwd || '').toLowerCase().includes(f) ||
      g.procs.some(p => (p.cmdline || '').toLowerCase().includes(f))
    );
  }

  groups.sort((a, b) =>
    b.procs.length - a.procs.length ||
    a.command.localeCompare(b.command) ||
    (a.cwd || '').localeCompare(b.cwd || '')
  );

  const portIndex = buildPortIndex(groups);

  if (args.json) {
    const out = groups.map((g, i) => ({
      ...g,
      sharedPorts: [...new Set(g.procs.flatMap(p => p.ports))]
        .filter(p => (portIndex.get(p) || []).length > 1)
        .map(p => ({
          port: p,
          alsoIn: (portIndex.get(p) || []).filter(j => j !== i).map(j => j + 1),
        })),
    }));
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  render(groups, portIndex);

  if (args.list) return;

  let selection = args.selection;
  if (!selection) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ask = q => new Promise(r => rl.question(q, r));
    const ans = await ask(`Select to kill ${c.dim}(e.g. 1,3 or 1-3 or "all" — enter to quit)${c.reset}: `);
    rl.close();
    selection = (ans || '').trim();
  }
  if (!selection || /^q/i.test(selection)) return;

  const indices = parseSelection(selection, groups.length);
  if (indices.length === 0) { console.log(`${c.yellow}Nothing selected.${c.reset}`); return; }

  console.log();
  console.log(`${c.bold}About to kill:${c.reset}`);
  let total = 0;
  for (const i of indices) {
    const g = groups[i];
    const allPorts = [...new Set(g.procs.flatMap(p => p.ports))].sort((a,b)=>a-b);
    console.log(`  ${c.yellow}[${i+1}]${c.reset} ${g.command} ${c.dim}—${c.reset} ${homeify(g.cwd) || '(no cwd)'}  ${c.dim}ports:${c.reset} ${c.green}${allPorts.join(',')}${c.reset}  ${c.dim}pids:${c.reset} ${g.procs.map(p=>p.pid).join(',')}`);
    total += g.procs.length;
  }
  console.log();

  if (!args.yes) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const ans = await new Promise(r => rl.question(`Kill ${total} process${total>1?'es':''}? ${args.force ? c.red+'[FORCE -9]'+c.reset+' ' : ''}${c.dim}(y/N)${c.reset}: `, r));
    rl.close();
    if (!/^y/i.test(ans.trim())) { console.log(`${c.dim}aborted.${c.reset}`); return; }
  }

  killGroups(groups, indices, args.force);
}

main().catch(e => { console.error(c.red + 'error: ' + e.message + c.reset); process.exit(1); });

#!/usr/bin/env node
/**
 * Panel r1's identity proof (02.12.2026): the platform panel was reorganised,
 * and no logic changed on the way.
 *
 *   node design-harness/identity-panel-r1.mjs [repo] [base-ref]        # defaults: . origin/staging
 *   node design-harness/identity-panel-r1.mjs [repo] [base-ref] --negative
 *
 * The reorganisation moved code between files — the dashboard's company read
 * into a hook, its approval tab into a page, its plan and status controls onto
 * the company page — so phase 5's per-file proof (identity-proof.mjs) cannot
 * see it. This one compares across files, in five checks:
 *
 *   A. Untouched. Every file the panel's logic leans on is byte-identical to
 *      the base: the three code managers, the modules card, the manual
 *      subscription dialog, the rail, the crumb, every context, every read and
 *      RPC client. Nothing under supabase/, tests/ or deploy/ changed at all,
 *      and src/lib gained exactly one file (the home's pure selections).
 *   B. Carried. Each block of logic that moved is the base's text, line for
 *      line, as one contiguous run in its new file. Indentation is ignored
 *      (a block moved out of a component changes depth); nothing else is. A
 *      line that was changed on purpose is listed with its reason and must
 *      still be the one that differs.
 *   C. Removed. Every line of the two rewritten pages (SuperAdminDashboard,
 *      CompaniesPage) that occurs in none of the panel's files is inside a
 *      declared range, with its reason.
 *   D. Behaviour in markup. Every `onX={…}` expression and every call that
 *      reads or writes (an RPC, a table, a read model, a navigation) in the two
 *      base pages occurs verbatim, whitespace-normalised, in the panel's files,
 *      or is declared dropped with its reason.
 *   E. Declarations are live. A declaration that no longer excuses anything
 *      fails the run, so a stale line cannot sit there excusing something else.
 *
 * `--negative` runs the proof three more times against deliberately broken
 * copies held in memory (one carried line changed, one handler deleted, one
 * removed line undeclared) and fails unless each one is caught.
 *
 * It proves presence and identity as text. Whether a dropped handler was only
 * look is the reviewer's reading of its declared reason.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const negative = args.includes('--negative');
const [repo = '.', base = 'origin/staging'] = args.filter(arg => !arg.startsWith('--'));

const DASH = 'src/pages/SuperAdminDashboard.tsx';
const LIST = 'src/pages/CompaniesPage.tsx';

/** Every file of the panel after the change; checks C and D search all of them. */
const PANEL_FILES = [
  DASH, LIST,
  'src/hooks/usePlatformCompanies.ts',
  'src/components/admin/platformCompanyLook.tsx',
  'src/pages/PlatformApprovalsPage.tsx',
  'src/pages/PlatformCodesPage.tsx',
  'src/components/admin/CompanyStatusControl.tsx',
  'src/components/admin/CompanyTariffCard.tsx',
  'src/components/admin/CompanyBillingTab.tsx',
  'src/components/admin/CompanyAuditTab.tsx',
  'src/lib/platformHome.ts',
  'src/components/AdminSidebar.tsx',
];

// ── A. Untouched ────────────────────────────────────────────────────────────
const UNTOUCHED_FILES = [
  'src/components/ActivationCodesManagement.tsx',
  'src/components/DiscountCodesManagement.tsx',
  'src/components/ReferralCodesManagement.tsx',
  'src/components/admin/CompanyModulesCard.tsx',
  'src/components/ManualSubscriptionModal.tsx',
  'src/components/AdminLayout.tsx',
  'src/components/ui/sidebarRail.tsx',
  'src/lib/navCrumb.ts',
];
const UNTOUCHED_TREES = ['supabase', 'tests', 'deploy', 'src/contexts', 'src/lib', 'src/utils', 'src/components/ui'];
/** The one file a tree above may differ by, each with its reason. */
const TREE_EXCEPTIONS = {
  'src/lib/platformHome.ts': 'added: the home queue\'s pure selections, tested in platformHome.test.ts',
  'src/lib/platformHome.test.ts': 'added: its test',
};

// ── B. Carried blocks: base [first, last] → the file it now lives in ───────
// Line numbers are the base's. `changed` names base lines inside the block
// that differ on purpose; the run must then match everywhere else.
const CARRIED = [
  { from: DASH, lines: [37, 118], to: 'src/hooks/usePlatformCompanies.ts', what: 'CompanyRow, PlatformKPIs and the KPI computation' },
  { from: DASH, lines: [186, 201], to: 'src/hooks/usePlatformCompanies.ts', what: 'the company list\'s state' },
  { from: DASH, lines: [233, 359], to: 'src/hooks/usePlatformCompanies.ts', what: 'load(): the companies read, the audited counts, the failure flag' },
  { from: DASH, lines: [370, 375], to: 'src/hooks/usePlatformCompanies.ts', what: 'the 60 s refresh that never re-reads the counts' },
  { from: DASH, lines: [122, 135], to: 'src/components/admin/platformCompanyLook.tsx', what: 'PLAN_LABEL and the status look' },
  { from: DASH, lines: [1400, 1413], to: 'src/components/admin/platformCompanyLook.tsx', what: 'plan tones and the plan select\'s look' },
  { from: DASH, lines: [1423, 1428], to: 'src/components/admin/platformCompanyLook.tsx', what: 'the status select\'s look' },
  { from: DASH, lines: [1435, 1448], to: 'src/components/admin/platformCompanyLook.tsx', what: 'StatusBadge and PlanBadge' },
  { from: DASH, lines: [159, 184], to: DASH, what: 'enterCompany(): the context a company is opened in' },
  { from: DASH, lines: [490, 520], to: DASH, what: 'attentionItems: the home\'s "Hinweise" card' },
  { from: DASH, lines: [159, 184], to: 'src/pages/PlatformApprovalsPage.tsx', what: 'enterCompany(), for the approvals page\'s own open button' },
  { from: DASH, lines: [419, 488], to: 'src/pages/PlatformApprovalsPage.tsx', what: 'handleApprove and handleReject' },
  { from: DASH, lines: [626, 830], to: 'src/pages/PlatformApprovalsPage.tsx', what: 'the approval queue\'s markup and its handlers',
    changed: {
      649: 'the pending company\'s name links to its company page (COMPANY_LINK_CLASS)',
      740: 'the rejected company\'s name links to its company page (COMPANY_LINK_CLASS)',
    } },
  { from: DASH, lines: [1335, 1387], to: 'src/pages/PlatformApprovalsPage.tsx', what: 'the reject dialog' },
  { from: DASH, lines: [377, 386], to: 'src/components/admin/CompanyStatusControl.tsx', what: 'handleStatusChange' },
  { from: DASH, lines: [1322, 1334], to: 'src/components/admin/CompanyStatusControl.tsx', what: 'the status change\'s confirmation' },
  { from: DASH, lines: [213, 231], to: 'src/components/admin/CompanyTariffCard.tsx', what: 'loadQuotes(): the billed-amount quotes' },
  { from: DASH, lines: [364, 368], to: 'src/components/admin/CompanyTariffCard.tsx', what: 'quotes read only under billing.manage' },
  { from: DASH, lines: [388, 417], to: 'src/components/admin/CompanyTariffCard.tsx', what: 'handlePlanChange, handleCycleChange, handleCarLimitChange' },
  { from: DASH, lines: [1388, 1395], to: 'src/components/admin/CompanyTariffCard.tsx', what: 'the manual subscription dialog\'s mount' },
  { from: LIST, lines: [39, 657], to: LIST, what: 'the list page\'s types, dialogs and the detail\'s state, up to the drawer' },
  { from: LIST, lines: [659, 727], to: LIST, what: 'the detail\'s users read and its handlers' },
  { from: LIST, lines: [877, 924], to: LIST, what: 'the users table (now the Benutzer tab)' },
  { from: LIST, lines: [928, 976], to: LIST, what: 'the danger zone (now in the Aktionen tab)' },
  { from: LIST, lines: [978, 1016], to: LIST, what: 'the invite dialog and the page\'s first state' },
  { from: LIST, lines: [1018, 1237], to: LIST, what: 'the page\'s state, reads, filters, lifecycle and hard-delete handlers' },
  { from: LIST, lines: [1249, 1373], to: LIST, what: 'the lifecycle dialog and the list\'s markup up to a row\'s name' },
  { from: LIST, lines: [1375, 1448], to: LIST, what: 'the rest of a row and the list\'s dialogs' },
];

// ── C. Removed lines, by base range, with the reason ───────────────────────
const REMOVED = {
  [DASH]: [
    { lines: [1, 35], why: 'imports: each new file imports what it uses' },
    { lines: [158, 158], why: 'canCodes: the codes moved to /admin/codes, which asks codes.manage itself' },
    { lines: [202, 202], why: 'activeSection: the home has no tabs (brief items 3, 4, 6)' },
    { lines: [362, 362], why: 'the mount read moved into usePlatformCompanies, with readCountsOnOpen as its option (declared in the hook\'s header)' },
    { lines: [522, 524], why: 'recentCompanies: the dashboard\'s companies tab goes (brief item 6); /admin/companies is the list' },
    { lines: [541, 1321], why: 'the dashboard\'s markup: tabs, KPI grid, status and plan bars, the second company table, recent signups and quick actions, replaced by the queue home; check D holds its handlers' },
    { lines: [1414, 1422], why: 'PLAN_TILE_CLASS, PLAN_DOT_CLASS: the plan distribution bar is dropped from the home' },
    { lines: [1429, 1433], why: 'QUICK_ACTION_CLASS: the quick actions are the navigation now' },
    { lines: [1449, 1485], why: 'PlanDistributionBar: dropped from the home' },
  ],
  [LIST]: [
    { lines: [1, 40], why: 'imports: Tabs, Link, Navigate, useParams, useSearchParams in; MoreVertical out with the dropdown' },
    { lines: [658, 658], why: 'actionMenuOpen: the lifecycle dropdown became the Aktionen tab\'s buttons' },
    { lines: [740, 940], why: 'the drawer\'s markup became the company page\'s six tabs; check D holds every handler' },
    { lines: [1017, 1017], why: 'viewingCompany is the address\'s (useParams) instead of a click held in state' },
    { lines: [1244, 1244], why: 'onEdit no longer leaves the page: the edit dialog is mounted on the company page, and setViewingCompany navigates now' },
    { lines: [1374, 1374], why: 'a row\'s name is a link to the company page (brief item 5)' },
    { lines: [1450, 1450], why: 'MENU_ITEM_CLASS: the dropdown is gone' },
  ],
};

// ── D. Handlers and calls dropped on purpose ───────────────────────────────
// `instead` (optional) is what now does the job; it must occur in the panel.
const TAB_GONE = 'the home has no tabs: approvals and codes are pages of their own, reached from the navigation (brief items 3, 4, 6)';
const MENU_GONE = 'the lifecycle dropdown became the Aktionen tab\'s buttons, under the same conditions; this only closed the menu';
const DROPPED = {
  [DASH]: {
    'onClick={() => { load(true, true); if (canBilling) loadQuotes(); }}': {
      why: 'the billed-amount quotes moved to the company page\'s Abo tab (CompanyTariffCard reads them there); the home refreshes its money card instead',
      instead: 'onClick={() => { load(true, true); if (canBilling) void loadMoney(); }}',
    },
    'onValueChange={value => setActiveSection(value as typeof activeSection)}': { why: TAB_GONE },
    'onClick={() => setActiveSection(tab.id)}': { why: TAB_GONE },
    "onClick={() => setActiveSection('discounts')}": { why: TAB_GONE, instead: "path: '/admin/codes'" },
    "onClick={() => setActiveSection('approvals')}": { why: TAB_GONE, instead: "path: '/admin/freigaben'" },
    "onClick={() => setActiveSection('referrals')}": { why: TAB_GONE, instead: "path: '/admin/codes'" },
    "onClick={() => setActiveSection('activation')}": { why: TAB_GONE, instead: "path: '/admin/codes'" },
  },
  [LIST]: {
    'onClick={() => setActionMenuOpen(v => !v)}': { why: MENU_GONE },
    'onClick={() => setActionMenuOpen(false)}': { why: MENU_GONE },
    "onClick={() => { onLifecycleAction(company, 'reactivate'); setActionMenuOpen(false); }}": { why: MENU_GONE, instead: "onClick={() => onLifecycleAction(company, 'reactivate')}" },
    "onClick={() => { onLifecycleAction(company, 'suspend'); setActionMenuOpen(false); }}": { why: MENU_GONE, instead: "onClick={() => onLifecycleAction(company, 'suspend')}" },
    "onClick={() => { onLifecycleAction(company, 'archive'); setActionMenuOpen(false); }}": { why: MENU_GONE, instead: "onClick={() => onLifecycleAction(company, 'archive')}" },
    "onClick={() => { onLifecycleAction(company, 'restore'); setActionMenuOpen(false); }}": { why: MENU_GONE, instead: "onClick={() => onLifecycleAction(company, 'restore')}" },
    'onEdit={c => { setEditingCompany(c); setViewingCompany(null); }}': {
      why: 'editing no longer leaves the company page: the edit dialog is mounted there too, and setViewingCompany navigates now',
      instead: 'onEdit={c => { setEditingCompany(c); }}',
    },
  },
};

// ────────────────────────────────────────────────────────────────────────────

const norm = text => text.replace(/\s+/g, ' ').trim();
const isComment = line => /^(\/\/|\*|\/\*|\{\/\*)/.test(line) || line === '*/' || line === '*/}';

function gitShow(file) {
  return execFileSync('git', ['-C', repo, 'show', `${base}:${file}`], { encoding: 'utf8', maxBuffer: 64 << 20 });
}
function readNow(file) {
  return readFileSync(join(repo, file), 'utf8');
}

/** Every `onXxx={…}` expression, braces balanced, strings and template literals skipped. */
function handlerExpressions(text) {
  const found = [];
  const re = /\bon[A-Z]\w*=\{/g;
  let match;
  while ((match = re.exec(text))) {
    const end = balancedEnd(text, re.lastIndex, '{', '}');
    if (end > 0) found.push(text.slice(match.index, end + 1));
  }
  return found;
}

/** Calls that read, write or move: the argument list must survive with them. */
function effectCalls(text) {
  const found = [];
  const re = /\b(callPlatformRpc|supabase\s*\.\s*(?:from|rpc)|fetch[A-Z]\w*|openCompany|navigate|showToast)\(/g;
  let match;
  while ((match = re.exec(text))) {
    const end = balancedEnd(text, re.lastIndex, '(', ')');
    if (end > 0) found.push(text.slice(match.index, end + 1));
  }
  return found;
}

function balancedEnd(text, from, open, close) {
  let depth = 1;
  for (let k = from; k < text.length; k += 1) {
    const ch = text[k];
    if (ch === '\'' || ch === '"' || ch === '`') { k = skipString(text, k); continue; }
    if (ch === open) depth += 1;
    else if (ch === close) { depth -= 1; if (depth === 0) return k; }
  }
  return -1;
}
function skipString(text, start) {
  const quote = text[start];
  for (let k = start + 1; k < text.length; k += 1) {
    if (text[k] === '\\') { k += 1; continue; }
    if (quote === '`' && text[k] === '$' && text[k + 1] === '{') { k = balancedEnd(text, k + 2, '{', '}'); continue; }
    if (text[k] === quote) return k;
  }
  return text.length;
}

function prove(world) {
  const failures = [];
  const fail = (check, message) => failures.push(`${check}  ${message}`);
  const now = file => world.files[file] ?? readNow(file);

  // A
  for (const file of UNTOUCHED_FILES) {
    if (now(file) !== gitShow(file)) fail('A', `${file} differs from ${base}`);
  }
  const changed = execFileSync('git', ['-C', repo, 'diff', '--name-only', base, '--', ...UNTOUCHED_TREES], { encoding: 'utf8' })
    .split('\n').filter(Boolean);
  const untracked = execFileSync('git', ['-C', repo, 'ls-files', '--others', '--exclude-standard', '--', ...UNTOUCHED_TREES], { encoding: 'utf8' })
    .split('\n').filter(Boolean);
  for (const file of [...changed, ...untracked]) {
    if (!(file in TREE_EXCEPTIONS)) fail('A', `${file} changed under a tree this PR must not touch`);
  }
  for (const file of Object.keys(TREE_EXCEPTIONS)) {
    if (!changed.includes(file) && !untracked.includes(file)) fail('E', `tree exception ${file} excuses nothing`);
  }

  // B
  const baseText = { [DASH]: gitShow(DASH), [LIST]: gitShow(LIST) };
  const baseLines = Object.fromEntries(Object.entries(baseText).map(([file, text]) => [file, text.split('\n')]));
  for (const block of CARRIED) {
    const [first, last] = block.lines;
    const want = [];
    for (let n = first; n <= last; n += 1) {
      const line = baseLines[block.from][n - 1].trim();
      if (line) want.push({ n, line });
    }
    const have = now(block.to).split('\n').map(line => line.trim()).filter(Boolean);
    const changedLines = block.changed ?? {};
    let matched = false;
    let usedChanges = new Set();
    for (let start = 0; start + want.length <= have.length && !matched; start += 1) {
      const differing = [];
      let ok = true;
      for (let k = 0; k < want.length; k += 1) {
        if (have[start + k] === want[k].line) continue;
        if (want[k].n in changedLines) { differing.push(want[k].n); continue; }
        ok = false;
        break;
      }
      if (ok && differing.length > 0 && have[start] === want[0].line) { matched = true; usedChanges = new Set(differing); }
      if (ok && differing.length === 0) { matched = true; usedChanges = new Set(); }
    }
    if (!matched) fail('B', `${block.from}:${first}-${last} (${block.what}) is not one contiguous run in ${block.to}`);
    for (const n of Object.keys(changedLines).map(Number)) {
      if (matched && !usedChanges.has(n)) fail('E', `${block.from}:${n} is declared changed but is carried unchanged`);
    }
  }

  // C
  const pool = new Set();
  for (const file of PANEL_FILES) for (const line of now(file).split('\n')) { const n = norm(line); if (n) pool.add(n); }
  for (const [file, ranges] of Object.entries(REMOVED)) {
    const used = new Set();
    baseLines[file].forEach((raw, index) => {
      const line = norm(raw);
      if (!line || isComment(line) || pool.has(line)) return;
      const n = index + 1;
      const range = ranges.find(r => n >= r.lines[0] && n <= r.lines[1]);
      if (range) used.add(range);
      else fail('C', `${file}:${n} is gone and no declared range covers it: ${line.slice(0, 100)}`);
    });
    for (const range of ranges) {
      if (!used.has(range)) fail('E', `${file}:${range.lines.join('-')} is declared removed but nothing in it is gone`);
    }
  }

  // D
  const haystack = norm(PANEL_FILES.map(now).join('\n'));
  for (const file of [DASH, LIST]) {
    const used = new Set();
    for (const expression of [...handlerExpressions(baseText[file]), ...effectCalls(baseText[file])]) {
      const key = norm(expression);
      if (haystack.includes(key)) continue;
      const dropped = DROPPED[file][key];
      if (dropped) {
        used.add(key);
        if (dropped.instead && !haystack.includes(norm(dropped.instead))) fail('D', `${file}: dropped "${key.slice(0, 80)}" names a replacement that is not there: ${dropped.instead}`);
        continue;
      }
      fail('D', `${file}: not carried and not declared: ${key.slice(0, 160)}`);
    }
    for (const key of Object.keys(DROPPED[file])) {
      if (!used.has(key)) fail('E', `${file}: dropped "${key.slice(0, 80)}" is declared but still present`);
    }
  }
  return failures;
}

function report(title, failures) {
  console.log(`${title}: ${failures.length === 0 ? 'PROVEN' : `${failures.length} failure(s)`}`);
  for (const failure of failures) console.log(`  ${failure}`);
}

const failures = prove({ files: {} });
report(`identity-panel-r1 against ${base}`, failures);
let exitCode = failures.length === 0 ? 0 : 1;

if (negative) {
  // Each control breaks one thing in memory; the proof must catch each.
  const target = 'src/components/admin/CompanyTariffCard.tsx';
  const carried = readNow(target);
  const probe = carried.indexOf('handlePlanChange');
  const controls = [
    { name: 'a carried line changed by one character', files: {
      [target]: carried.slice(0, probe) + carried.slice(probe).replace('handlePlanChange', 'handlePlanChangE'),
    } },
    { name: 'a handler deleted from the approvals page', files: {
      'src/pages/PlatformApprovalsPage.tsx': readNow('src/pages/PlatformApprovalsPage.tsx').replace(/onClick=\{\(\) => handleApprove\(/, 'data-x={() => handleApprove('),
    } },
    // A line the base held that no block carries and no range declares removed: only check C sees it.
    { name: 'a removed line no range declares', files: Object.fromEntries(PANEL_FILES
      .filter(file => readNow(file).includes('const { priceBook } = useAppConfig();'))
      .map(file => [file, readNow(file).replace('const { priceBook } = useAppConfig();', 'const { priceBook: book } = useAppConfig();')])) },
    { name: 'a code manager changed', files: {
      'src/components/ActivationCodesManagement.tsx': readNow('src/components/ActivationCodesManagement.tsx') + '\n',
    } },
  ];
  for (const control of controls) {
    const changedAny = Object.entries(control.files).some(([file, text]) => text !== readNow(file));
    const found = prove(control);
    const caught = found.length > 0;
    const checks = [...new Set(found.map(f => f.split(' ')[0]))].join(', ');
    console.log(`negative control, ${control.name}: ${!changedAny ? 'DID NOT APPLY' : caught ? `caught by ${checks}` : 'MISSED'}`);
    if (!changedAny || !caught) exitCode = 1;
  }
}

process.exit(exitCode);

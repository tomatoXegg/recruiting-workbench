#!/usr/bin/env node
/**
 * Synchronizes recruiting-copilot's B-side OpenCLI adapters (`ehire`, `zhaopin-hr`)
 * into `~/.opencli/clis/` (and seeds missing files in `~/.opencli/sites/` without overwriting
 * user-verified endpoints/fixtures).
 *
 * Strictly refuses C-side namespaces (`51job`, `zhaopin`).
 */
import { copyFile, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_ADAPTERS_ROOT = path.resolve(SCRIPT_DIR, '..', 'adapters', 'opencli');
export const SUPPORTED_SITES = Object.freeze(['ehire', 'zhaopin-hr']);
export const FORBIDDEN_C_SIDE_SITES = new Set(['51job', 'zhaopin', 'we.51job.com', 'sou.zhaopin.com']);

const syncError = (code, message, exitCode = 1) =>
  Object.assign(new Error(message), { code, exitCode });

async function exists(targetPath) {
  try {
    await stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function filesEqual(a, b) {
  try {
    const [bufA, bufB] = await Promise.all([readFile(a), readFile(b)]);
    return bufA.equals(bufB);
  } catch {
    return false;
  }
}

export function resolveSiteList(rawSites) {
  if (!rawSites || rawSites.length === 0) return [...SUPPORTED_SITES];
  const tokens = Array.isArray(rawSites)
    ? rawSites.flatMap(item => String(item).split(','))
    : String(rawSites).split(',');
  const cleaned = [...new Set(tokens.map(s => s.trim().toLowerCase()).filter(Boolean))];
  if (cleaned.length === 0) return [...SUPPORTED_SITES];
  for (const site of cleaned) {
    if (FORBIDDEN_C_SIDE_SITES.has(site)) {
      throw syncError(
        'OPENCLI_C_SIDE_FORBIDDEN',
        `禁止同步 C 端站点「${site}」：必须严格使用 B 端站点名 ehire（ehire.51job.com）或 zhaopin-hr（rd6.zhaopin.com）`,
        2
      );
    }
    if (!SUPPORTED_SITES.includes(site)) {
      throw syncError(
        'OPENCLI_SITE_UNKNOWN',
        `未知的 OpenCLI B 端站点「${site}」（仅支持：${SUPPORTED_SITES.join(', ')}）`,
        2
      );
    }
  }
  return cleaned;
}

export async function syncOpencliAdapters({
  opencliHome = process.env.OPENCLI_HOME || path.join(os.homedir(), '.opencli'),
  sourceRoot = DEFAULT_ADAPTERS_ROOT,
  sites = SUPPORTED_SITES,
  dryRun = false,
  checkOnly = false,
  forceSites = false,
} = {}) {
  const targetSites = resolveSiteList(sites);
  const resolvedHome = path.resolve(opencliHome);
  const resolvedSource = path.resolve(sourceRoot);
  const clisDir = path.join(resolvedHome, 'clis');
  const sitesDir = path.join(resolvedHome, 'sites');

  const actions = [];
  let pendingChanges = 0;

  for (const site of targetSites) {
    const srcSiteClis = path.join(resolvedSource, site);
    if (!(await exists(srcSiteClis))) {
      throw syncError('OPENCLI_SOURCE_MISSING', `缺少 adapter 源码目录：${srcSiteClis}`);
    }
    const dstSiteClis = path.join(clisDir, site);
    const entries = (await readdir(srcSiteClis, { withFileTypes: true }))
      .filter(e => e.isFile() && e.name.endsWith('.js'))
      .sort((a, b) => a.name.localeCompare(b.name));

    if (!dryRun && !checkOnly) {
      await mkdir(dstSiteClis, { recursive: true });
    }

    for (const entry of entries) {
      const srcFile = path.join(srcSiteClis, entry.name);
      const dstFile = path.join(dstSiteClis, entry.name);
      const identical = await filesEqual(srcFile, dstFile);
      if (identical) {
        actions.push({ kind: 'cli', site, file: entry.name, status: 'unchanged' });
      } else {
        pendingChanges++;
        if (!dryRun && !checkOnly) {
          await copyFile(srcFile, dstFile);
          actions.push({ kind: 'cli', site, file: entry.name, status: 'synced' });
        } else {
          actions.push({ kind: 'cli', site, file: entry.name, status: 'needs_sync' });
        }
      }
    }

    const srcSiteSeed = path.join(resolvedSource, 'sites', site);
    if (await exists(srcSiteSeed)) {
      const dstSiteSeed = path.join(sitesDir, site);
      const seedEntries = (await readdir(srcSiteSeed, { withFileTypes: true }))
        .filter(e => e.isFile())
        .sort((a, b) => a.name.localeCompare(b.name));
      if (!dryRun && !checkOnly) {
        await mkdir(dstSiteSeed, { recursive: true });
      }
      for (const entry of seedEntries) {
        const srcFile = path.join(srcSiteSeed, entry.name);
        const dstFile = path.join(dstSiteSeed, entry.name);
        const alreadyExists = await exists(dstFile);
        if (alreadyExists && !forceSites) {
          actions.push({ kind: 'site_seed', site, file: entry.name, status: 'preserved' });
          continue;
        }
        const identical = alreadyExists && (await filesEqual(srcFile, dstFile));
        if (identical) {
          actions.push({ kind: 'site_seed', site, file: entry.name, status: 'unchanged' });
        } else {
          pendingChanges++;
          if (!dryRun && !checkOnly) {
            await copyFile(srcFile, dstFile);
            actions.push({ kind: 'site_seed', site, file: entry.name, status: 'seeded' });
          } else {
            actions.push({ kind: 'site_seed', site, file: entry.name, status: 'needs_seed' });
          }
        }
      }
    }
  }

  return {
    ok: true,
    mode: checkOnly ? 'check' : (dryRun ? 'dry-run' : 'sync'),
    opencliHome: resolvedHome,
    sites: targetSites,
    pendingChanges,
    inSync: pendingChanges === 0,
    actions,
  };
}

function parseCliArgs(argv) {
  const opts = {
    opencliHome: undefined,
    sites: undefined,
    dryRun: false,
    checkOnly: false,
    forceSites: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--check') opts.checkOnly = true;
    else if (arg === '--force-sites') opts.forceSites = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--opencli-home') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw syncError('INVALID_ARGUMENT', '--opencli-home requires a path', 2);
      opts.opencliHome = val;
    } else if (arg === '--sites') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw syncError('INVALID_ARGUMENT', '--sites requires a comma-separated list', 2);
      opts.sites = val;
    } else if (arg === '-h' || arg === '--help') {
      process.stdout.write(
        'Usage: sync-opencli-adapters.mjs [--opencli-home <dir>] [--sites ehire,zhaopin-hr] [--check] [--dry-run] [--force-sites] [--json]\n'
      );
      process.exit(0);
    } else {
      throw syncError('INVALID_ARGUMENT', `Unknown option: ${arg}`, 2);
    }
  }
  return opts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const result = await syncOpencliAdapters(opts);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const synced = result.actions.filter(a => a.status === 'synced' || a.status === 'seeded').length;
      const unchanged = result.actions.filter(a => a.status === 'unchanged' || a.status === 'preserved').length;
      const pending = result.actions.filter(a => a.status === 'needs_sync' || a.status === 'needs_seed').length;
      process.stdout.write(
        `OpenCLI B-side adapters (${result.sites.join(', ')}) [${result.mode}] -> ${result.opencliHome}\n` +
        `  synced/seeded: ${synced}, unchanged/preserved: ${unchanged}, pending: ${pending}\n`
      );
    }
    if (opts.checkOnly && !result.inSync) {
      process.exitCode = 1;
    }
  } catch (err) {
    process.stderr.write(`Error (${err?.code ?? 'SYNC_ERROR'}): ${err?.message ?? String(err)}\n`);
    process.exitCode = err?.exitCode ?? 1;
  }
}

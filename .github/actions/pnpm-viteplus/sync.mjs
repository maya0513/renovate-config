import { checkMode, readPreparation } from '../lib/state.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const manifest = path => JSON.parse(readFileSync(path, 'utf8'));
const declarations = ['package.json', 'pnpm-workspace.yaml'];
const readDeclarations = () => declarations.map(path => readFileSync(path, 'utf8'));
const isAllowedArtifact = (path, allowed) => allowed.some(root => resolve(path) === root || resolve(path).startsWith(`${root}/`));
const statePath = join(process.env.RUNNER_TEMP, 'viteplus-state.json');
const require = createRequire(join(process.cwd(), 'package.json'));
const packagePath = (name, from = require) => {
  // Read installed manifests independently of exports, without loading package code.
  for (const directory of from.resolve.paths(name) ?? []) {
    const path = join(directory, name, 'package.json');
    try {
      manifest(path);
      return realpathSync(path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw Object.assign(new Error(`Cannot resolve package manifest: ${name}`), { code: 'MODULE_NOT_FOUND' });
};
// The synchronized graph is verified separately. Its packages must not be
// recorded as unrelated wherever they are reached: consumers such as Astro
// or Tailwind depend on the vite alias, so walking their trees would
// otherwise record Vite+ internals and reject every Vite+ update that
// changes them.
const synchronized = new Set(['vite-plus', '@vitest/coverage-v8', 'vitest', 'vite', '@voidzero-dev/vite-plus-core']);
const unrelated = project => {
  const versions = new Map();
  const visited = new Set();
  const visit = (name, from, optional = false) => {
    if (synchronized.has(name)) return;
    let path;
    try { path = realpathSync(packagePath(name, from)); }
    catch (error) { if (optional && error.code === 'MODULE_NOT_FOUND') return; throw error; }
    if (visited.has(path)) return;
    visited.add(path);
    const pkg = manifest(path);
    const found = versions.get(pkg.name) ?? new Set();
    found.add(pkg.version);
    versions.set(pkg.name, found);
    const child = createRequire(path);
    for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) {
      visit(dep, child, Object.hasOwn(pkg.optionalDependencies ?? {}, dep));
    }
  };
  for (const name of Object.keys({ ...project.dependencies, ...project.devDependencies, ...project.optionalDependencies })) {
    visit(name, require, Object.hasOwn(project.optionalDependencies ?? {}, name));
  }
  return Object.fromEntries([...versions].sort(([a], [b]) => a.localeCompare(b)).map(([name, values]) => [name, [...values].sort()]));
};

function synchronizeOverrides(workspace, overrides) {
  // Only edit plain scalar overrides in a block mapping. Refuse anchors,
  // flow mappings and ambiguous selectors instead of rewriting other YAML.
  const lines = workspace.split('\n');
  const roots = lines.map((line, index) => /^overrides:\s*(?:#.*)?$/.test(line) ? index : -1).filter(index => index >= 0);
  assert.equal(roots.length, 1, 'pnpm-workspace.yaml needs a plain overrides block');
  const start = roots[0];
  let end = start + 1;
  while (end < lines.length && (!lines[end].trim() || /^\s|^#/.test(lines[end]))) end++;
  for (const [name, value] of Object.entries(overrides)) {
    const pattern = new RegExp(`^( +)(?:'(${name}(?:@\\*)?)'|"(${name}(?:@\\*)?)"|(${name}(?:@\\*)?)):\\s*(.*?)\\s*$`);
    const matches = [];
    for (let i = start + 1; i < end; i++) {
      const match = pattern.exec(lines[i]);
      if (match) matches.push({ index: i, match });
    }
    assert(matches.length <= 1, `Ambiguous ${name} overrides`);
    if (matches.length === 1) {
      const { index, match } = matches[0];
      assert.match(match[5], /^(?:'[^']*'|"[^"\\]*"|[^\s{}\[\]&*!#]+)(?:\s+#.*)?$/, `Unsupported ${name} override scalar`);
      const scalar = /^(?:'[^']*'|"[^"\\]*"|[^\s{}\[\]&*!#]+)/.exec(match[5])[0];
      const previous = scalar.replace(/^['"]|['"]$/g, '');
      if (previous !== value) {
        // Replace only the scalar: keep the key as written, the scalar's
        // quoting style and any trailing comment, so unrelated formatting
        // in a hand-maintained workspace file is not normalized away.
        const key = match[2] !== undefined ? `'${match[2]}'` : match[3] !== undefined ? `"${match[3]}"` : match[4];
        let rendered = value;
        if (scalar.startsWith('"')) rendered = JSON.stringify(value);
        else if (scalar.startsWith("'")) rendered = value.includes("'") ? JSON.stringify(value) : `'${value}'`;
        else if (!/^[^\s{}\[\]&*!#'"]+$/.test(value)) rendered = JSON.stringify(value);
        lines[index] = `${match[1]}${key}: ${rendered}${match[5].slice(scalar.length)}`;
      }
    } else {
      const indent = /^ +/.exec(lines.slice(start + 1, end).find(line => /^ +\S/.test(line)) ?? '')?.[0] ?? '  ';
      lines.splice(end++, 0, `${indent}${JSON.stringify(`${name}@*`)}: ${JSON.stringify(value)}`);
    }
  }
  return lines.join('\n');
}

const lockedVitestVersions = () => {
  const versions = new Set();
  // pnpm 12 can write a separate settings document. Inspect only
  // the final graph document, excluding override selectors.
  const lock = readFileSync('pnpm-lock.yaml', 'utf8').split(/^---[ \t]*\r?$/m).at(-1);
  let section = '';
  for (const line of lock.split('\n')) {
    if (/^[^\s#]/.test(line)) section = /^([A-Za-z]+):/.exec(line)?.[1] ?? '';
    if (section !== 'packages' && section !== 'snapshots') continue;
    const match = /^ {2}['"]?vitest@([^(:\n'"]+)/.exec(line);
    if (match) versions.add(match[1]);
  }
  return [...versions];
};

// Always verify in a fresh process: pnpm can switch node_modules symlinks.
const graph = (state) => {
  const vpPath = packagePath('vite-plus');
  const vp = manifest(vpPath);
  assert.equal(vp.version, state.version, 'Synchronization must not update Vite+');
  assert.equal(vp.dependencies?.vitest, state.bundled, 'Bundled Vitest changed during synchronization');
  const fromRunner = createRequire(vpPath);
  const runnerPath = packagePath('vitest', fromRunner);
  assert.deepEqual(lockedVitestVersions(), [state.bundled], 'The lockfile must resolve a single Vitest version');
  assert.equal(manifest(runnerPath).version, state.bundled, 'The runner differs from bundled Vitest');
  // Coverage is opt-in: projects that do not declare it skip every
  // coverage check. States written before this field existed keep the
  // previous behavior of requiring coverage.
  if (state.coverage !== false) {
    const coveragePath = packagePath('@vitest/coverage-v8');
    const fromCoverage = createRequire(coveragePath);
    assert.equal(manifest(coveragePath).version, state.bundled, 'Coverage and bundled Vitest differ');
    assert.equal(realpathSync(packagePath('vitest', fromCoverage)), realpathSync(runnerPath), 'Multiple Vitest instances are resolved');
  }
  const vite = manifest(packagePath('vite', fromRunner));
  assert.equal(vite.name, '@voidzero-dev/vite-plus-core', 'The Vite alias does not match');
  if (state.core) assert.equal(vite.version, state.core, 'The Vite core differs from bundled Vite');
  assert.deepEqual(unrelated(manifest('package.json')), state.unrelated, 'Unrelated dependency versions changed');
};

function verify() {
  const state = manifest(statePath);
  assert.deepEqual(readDeclarations(), state.declarations, 'Post-update task changed synchronized declarations');
  graph(state);
}

// Use identical safeguards during synchronization and final validation.
const pnpm = (...args) => execFileSync('pnpm', [
  ...args, '--ignore-scripts', '--ignore-pnpmfile',
  '--pm-on-fail=error',
], { stdio: 'inherit' });

// Captured variant of pnpm() for paths that must inspect a failure before
// deciding how to proceed. Captured output is forwarded untouched.
const pnpmCapture = (args) => spawnSync('pnpm', [
  ...args, '--ignore-scripts', '--ignore-pnpmfile',
  '--pm-on-fail=error',
], { encoding: 'utf8' });
const forward = (result) => {
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
};
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Package names whose resolution pnpm refused on release-age grounds. The
// version pnpm names is only the first immature candidate it considered:
// exempting that version makes pnpm settle for it even when a newer version
// in the same range is the one the update needs, so the named version must
// never be exempted directly.
const blockedByReleaseAge = (output) => {
  if (!output.includes('ERR_PNPM_NO_MATURE_MATCHING_VERSION')) return [];
  const names = new Set();
  for (const match of output.matchAll(/^\s+(\S+) was published at /gm)) {
    const name = match[1].slice(0, match[1].lastIndexOf('@'));
    if (name) names.add(name);
  }
  return [...names];
};

// Versions of one package resolved in the final lockfile document.
const resolvedVersions = (name) => {
  const lock = readFileSync('pnpm-lock.yaml', 'utf8').split(/^---[ \t]*\r?$/m).at(-1);
  const pattern = new RegExp(`^ {2}'?${escapeRegExp(name)}@([^(:\\s'"]+)`);
  const versions = new Set();
  let section = '';
  for (const line of lock.split('\n')) {
    if (/^[^\s#]/.test(line)) section = /^([A-Za-z]+):/.exec(line)?.[1] ?? '';
    if (section !== 'packages' && section !== 'snapshots') continue;
    const match = pattern.exec(line);
    if (match) versions.add(match[1]);
  }
  return [...versions];
};

const exemptionPattern = /^((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*)?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?)$/;

// Entries already listed under minimumReleaseAgeExclude in the workspace.
const existingExemptions = (workspace) => {
  const entries = [];
  let inside = false;
  for (const line of workspace.split('\n')) {
    if (/^minimumReleaseAgeExclude:\s*(?:#.*)?$/.test(line)) { inside = true; continue; }
    if (inside) {
      const item = /^\s+-\s*['"]?([^'"\s#]+)['"]?\s*(?:#.*)?$/.exec(line);
      if (item) { entries.push(item[1]); continue; }
      if (/^\S/.test(line)) inside = false;
    }
  }
  return entries;
};

// Append exact-version exemptions to pnpm-workspace.yaml, preserving the
// file's existing text. Only the block-sequence form is edited; any other
// shape is refused rather than rewritten.
const addExemptions = (workspace, additions) => {
  for (const entry of additions) assert.match(entry, exemptionPattern, `Refusing a non-exact release-age exemption: ${entry}`);
  const lines = workspace.split('\n');
  const roots = lines.map((line, index) => /^minimumReleaseAgeExclude:\s*(?:#.*)?$/.test(line) ? index : -1).filter(index => index >= 0);
  assert(roots.length <= 1, 'Ambiguous minimumReleaseAgeExclude');
  const render = (entry, indent) => [
    `${indent}# Exempted by dependency-artifacts generation: blocked by minimumReleaseAge during regeneration`,
    `${indent}- '${entry}'`,
  ];
  if (roots.length === 1) {
    let end = roots[0] + 1;
    let indent = '  ';
    while (end < lines.length && (!lines[end].trim() || /^\s|^#/.test(lines[end]))) {
      const item = /^(\s+)-\s/.exec(lines[end]);
      if (item) indent = item[1];
      end++;
    }
    const fresh = additions.filter(entry => !existingExemptions(workspace).includes(entry));
    lines.splice(end, 0, ...fresh.flatMap(entry => render(entry, indent)));
    return lines.join('\n');
  }
  assert(!/^minimumReleaseAgeExclude:/m.test(workspace), 'Unsupported minimumReleaseAgeExclude form');
  const anchors = lines.map((line, index) => /^minimumReleaseAge(?:IgnoreMissingTime|Strict)?:/.test(line) ? index : -1).filter(index => index >= 0);
  assert(anchors.length > 0, 'Cannot place minimumReleaseAgeExclude without a minimumReleaseAge setting');
  lines.splice(Math.max(...anchors) + 1, 0, 'minimumReleaseAgeExclude:', ...additions.flatMap(entry => render(entry, '  ')));
  return lines.join('\n');
};

// One resolving install. When the release-age gate refuses versions the
// branch itself updates, learn the versions resolution actually picks from
// a probe whose package-wide exemptions exist only on its command line,
// then persist exact-version exemptions for those versions alone and
// resolve again under the workspace's own policy.
function regenerate() {
  for (let round = 0; round < 4; round++) {
    const result = pnpmCapture(['install', '--no-frozen-lockfile']);
    if (result.status === 0) { forward(result); return; }
    const blocked = blockedByReleaseAge(`${result.stdout ?? ''}\n${result.stderr ?? ''}`);
    if (blocked.length === 0 || round === 3) { forward(result); assert.equal(result.status, 0, 'Dependency regeneration failed'); }
    const workspace = readFileSync('pnpm-workspace.yaml', 'utf8');
    const exempted = existingExemptions(workspace);
    const previous = new Map(blocked.map(name => [name, resolvedVersions(name)]));
    const probe = pnpmCapture(['install', '--no-frozen-lockfile',
      ...exempted.map(entry => `--config.minimum-release-age-exclude=${entry}`),
      ...blocked.map(name => `--config.minimum-release-age-exclude=${name}`)]);
    if (probe.status !== 0) { forward(probe); assert.equal(probe.status, 0, 'Release-age probe install failed'); }
    const additions = blocked.flatMap(name => resolvedVersions(name)
      .filter(version => !previous.get(name).includes(version))
      .map(version => `${name}@${version}`))
      .filter(entry => !exempted.includes(entry));
    assert(additions.length > 0, 'Release-age regeneration made no progress');
    writeFileSync('pnpm-workspace.yaml', addExemptions(workspace, additions));
    console.log(`minimumReleaseAge exemptions added during generation: ${additions.join(', ')}`);
  }
}

// The first install normally replays the branch's lockfile. A branch whose
// declarations moved without a regenerated lockfile — the shape a
// release-age refusal leaves behind — cannot start there: regenerate
// first, then replay. Callers in verification mode never reach this.
function installInitial(before) {
  const result = pnpmCapture(['install', '--frozen-lockfile']);
  if (result.status === 0) { forward(result); return; }
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (!output.includes('ERR_PNPM_OUTDATED_LOCKFILE')) { forward(result); assert.equal(result.status, 0, 'Initial frozen install failed'); }
  regenerate();
  pnpm('install', '--frozen-lockfile');
  before[0] = readFileSync(declarations[0], 'utf8');
  before[1] = readFileSync(declarations[1], 'utf8');
}

function synchronize() {
  const preceding = process.env.PREPARATION_STATE ? readPreparation(process.env.PREPARATION_STATE) : undefined;
  const explicit = process.env.VERIFY_ONLY;
  const mode = checkMode(explicit || preceding?.verifyOnly || 'true');
  assert(!preceding || mode === preceding.verifyOnly, 'Explicit verify-only contradicts preparation state');
  process.env.VERIFY_ONLY = mode;
  const allowed = preceding?.preparedPaths
    ? readFileSync(preceding.preparedPaths, 'utf8').split('\0').filter(Boolean).map(path => resolve(path)) : [];
  const dirty = execFileSync('git', ['diff', '--name-only', '-z'], { encoding: 'utf8' }) +
    execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { encoding: 'utf8' });
  assert(dirty.split('\0').filter(Boolean).every(path => isAllowedArtifact(path, allowed)), 'Start from a clean checkout except prepared artifacts');
  assert.equal(git('diff', '--cached', '--name-only'), '', 'Start without staged changes');
  for (const path of [...declarations, 'pnpm-lock.yaml']) {
    assert(lstatSync(path).isFile(), `${path} must be a regular file`);
    assert.equal(git('ls-files', '--', path), path, `${path} must be tracked`);
  }
  const before = readDeclarations();
  const project = JSON.parse(before[0]);
  const coverage = project.devDependencies?.['@vitest/coverage-v8'];
  const hasCoverage = coverage !== undefined;
  if (hasCoverage) {
    assert.equal(typeof coverage, 'string', '@vitest/coverage-v8 must be declared as a version string in devDependencies');
    assert.match(coverage, /^\d+(?:\.\d+\.\d+)?$/, 'Coverage must use a major-only declaration or an exact stable version');
  }
  if (process.env.VERIFY_ONLY === 'true') pnpm('install', '--frozen-lockfile');
  else installInitial(before);
  const vp = manifest(packagePath('vite-plus'));
  const bundled = vp.dependencies?.vitest;
  assert.equal(typeof bundled, 'string', 'Vite+ must declare its bundled Vitest');
  assert.match(bundled, /^\d+\.\d+\.\d+$/, 'Bundled Vitest must be an exact stable version');
  if (hasCoverage) {
    assert.equal(bundled.split('.')[0], coverage.split('.')[0], 'Vite+ changed its bundled Vitest major; review compatibility before updating');
  }
  const state = {
    component: 'pnpm-viteplus', base: git('rev-parse', 'HEAD'), root: git('rev-parse', '--show-toplevel'),
    verifyOnly: process.env.VERIFY_ONLY, version: vp.version, bundled, coverage: hasCoverage, unrelated: unrelated(project),
  };

  const alias = vp.dependencies?.vite;
  assert.equal(typeof alias, 'string', 'Vite+ must declare its bundled Vite alias');
  assert.match(alias, /^npm:@voidzero-dev\/vite-plus-core@\d+\.\d+\.\d+$/, 'Bundled Vite must be an exact stable alias');
  state.core = alias.split('@').at(-1);
  if (hasCoverage) project.devDependencies['@vitest/coverage-v8'] = bundled;
  const workspace = synchronizeOverrides(before[1], { vite: alias, vitest: bundled });
  const expected = [hasCoverage && coverage !== bundled ? `${JSON.stringify(project, null, 2)}\n` : before[0], workspace];
  if (process.env.VERIFY_ONLY === 'true') {
    assert.deepEqual(before, expected, 'Vite+ declarations are out of date; regenerate and commit them');
  } else {
    expected.forEach((text, index) => { if (text !== before[index]) writeFileSync(declarations[index], text); });
  }
  state.declarations = readDeclarations();
  writeFileSync(statePath, JSON.stringify(state));
  const verifyGraph = () => spawnSync(process.execPath, [process.argv[1], '--graph'], { encoding: 'utf8' });
  if (process.env.VERIFY_ONLY === 'true') {
    const result = verifyGraph();
    assert.equal(result.status, 0, result.stderr || String(result.error));
  } else if (state.declarations.some((text, index) => text !== before[index])) {
    regenerate();
  } else if (hasCoverage && verifyGraph().status !== 0) {
    pnpm('update', `@vitest/coverage-v8@${bundled}`, '--no-save');
  }
  if (process.env.VERIFY_ONLY !== 'true') {
    // Regeneration legitimately rewrites pnpm-workspace.yaml: healing adds
    // exact-version exemptions and pruning drops obsolete ones. Record the
    // workspace generation produced so the guards below and in final
    // validation reject only later changes. package.json stays strict.
    state.declarations[1] = readFileSync(declarations[1], 'utf8');
    writeFileSync(statePath, JSON.stringify(state));
  }
  pnpm('install', '--frozen-lockfile');
  const result = verifyGraph();
  assert.equal(result.status, 0, result.stderr || String(result.error));
  assert.deepEqual(readDeclarations(), state.declarations, 'pnpm changed dependency declarations');
  const modified = git('diff', '--name-only').split('\n').filter(Boolean);
  assert(modified.every(path => [...declarations, 'pnpm-lock.yaml'].includes(path) || isAllowedArtifact(path, allowed)), 'Only dependency artifacts may change');
  assert.equal(git('ls-files', '--others', '--exclude-standard'), '', 'Synchronization created unrelated files');
  git('diff', '--check');
  console.log(hasCoverage
    ? `Vite+ ${vp.version}: verified single Vitest / coverage ${bundled}`
    : `Vite+ ${vp.version}: verified single Vitest ${bundled} (coverage not declared)`);
}

switch (process.argv[2]) {
  case '--graph': graph(manifest(statePath)); break;
  case '--verify': verify(); break;
  case undefined: synchronize(); break;
  default: throw new Error(`Unknown synchronization mode: ${process.argv[2]}`);
}

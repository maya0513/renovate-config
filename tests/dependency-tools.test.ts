import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { fixture, git, write, releaseAgePolicy } from './helpers/pnpm-artifacts.ts';
import { packageRegistry } from './helpers/package-registry.ts';

interface Tool { version: string; install_path: string; installed: boolean }
const configuration = fileURLToPath(new URL('./fixtures/', import.meta.url));
// These tests need the fixed old executable pairs from tests/fixtures, which
// are installed only in CI so local runs do not accumulate old versions.
const ciOnly = process.env.CI ? false : 'fixture executable tests run in CI only';
function tools(name: string): Tool[] {
  const versions: Tool[] = JSON.parse(execFileSync('mise', ['-C', configuration, 'ls', '--current', '--json', name], { encoding: 'utf8' }));
  assert.equal(versions.length, 2, `Declare two ${name} versions in the test mise configuration`);
  assert(versions.every(tool => tool.installed), 'Run mise run test:tools before the transition tests');
  return versions.sort((a, b) => a.version.localeCompare(b.version, undefined, { numeric: true }));
}

for (const engines of [undefined, { node: '>=24 <27' }, { node: '<1' }]) {
  test(`real locked mise ranges and pnpm ${engines ? `evaluate engines ${engines.node}` : 'allow absent engines'}`, { timeout: 60_000, skip: ciOnly }, async t => {
    const f = fixture(t, {
      '.gitignore': 'node_modules/\n',
      'mise.toml': '[tools]\nnode = "24"\npnpm = "12"\n',
      'mise.lock': readFileSync(new URL('./fixtures/ranges.lock', import.meta.url), 'utf8'),
      'package.json': JSON.stringify({ name: 'engine-compatibility', private: true, packageManager: 'pnpm@12.10.1', devDependencies: { ordinary: '1.0.0' } }),
      'pnpm-workspace.yaml': releaseAgePolicy + 'pmOnFail: error\nengineStrict: true\n',
    });
    const pnpm = tools('pnpm')[0]!;
    const registry = await packageRegistry(t, f.root, [pnpm.version]);
    const mise = realpathSync(execFileSync('which', ['mise'], { encoding: 'utf8' }).trim());
    const nodeHome = execFileSync(mise, ['where', 'node'], { encoding: 'utf8' }).trim();
    write(f.root, 'empty.toml', '');
    const env = {
      ...registry.env, MISE_TRUSTED_CONFIG_PATHS: f.repo, TEST_REAL_MISE: mise,
      MISE_DATA_DIR: dirname(dirname(dirname(nodeHome))),
      MISE_GLOBAL_CONFIG_FILE: join(f.root, 'empty.toml'), MISE_SYSTEM_CONFIG_FILE: join(f.root, 'empty.toml'),
      MISE_SHIMS_DIR: join(f.root, 'shims'),
    };
    // Only the generic test fixture's mise/pnpm shims are replaced. All public
    // component steps, locked selection and final frozen checks execute normally.
    write(f.bin, 'mise', '#!/bin/sh\nexec "$TEST_REAL_MISE" "$@"\n');
    chmodSync(join(f.bin, 'mise'), 0o755);
    rmSync(join(f.bin, 'pnpm')); symlinkSync(join(pnpm.install_path, 'pnpm'), join(f.bin, 'pnpm'));
    execFileSync(join(pnpm.install_path, 'pnpm'), ['install', '--lockfile-only', '--ignore-scripts', '--ignore-pnpmfile', '--pm-on-fail=error'], {
      cwd: f.repo, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    write(f.repo, 'package.json', JSON.stringify({ name: 'engine-compatibility', private: true, engines, packageManager: 'pnpm@12.10.1', devDependencies: { ordinary: '1.0.0' } }));
    git(f.repo, 'add', '.'); git(f.repo, 'commit', '-m', 'initial pnpm lock');
    const base = git(f.repo, 'rev-parse', 'HEAD');
    const locked = readFileSync(join(f.repo, 'mise.lock'), 'utf8');
    const run = () => f.prepare({ ...env, VERIFY_ONLY: 'true', LOCK_GROUPS: JSON.stringify([
      { lockfile: 'mise.lock', tools: ['node', 'pnpm'], platforms: ['linux-x64'], verify: 'locked' },
    ]) });
    if (engines?.node === '<1') {
      assert.throws(run, error => {
        assert(error instanceof Error && 'stdout' in error);
        assert.match(String(error.stdout) + String((error as Error & { stderr?: string }).stderr), /ERR_PNPM_UNSUPPORTED_ENGINE/);
        return true;
      });
      f.assertNoPayload();
    } else {
      run(); assert.equal(f.outputs().changed, 'false');
    }
    assert.equal(git(f.repo, 'rev-parse', 'HEAD'), base);
    assert.equal(readFileSync(join(f.repo, 'mise.lock'), 'utf8'), locked);
  });
}

for (const viteplus of [false, true]) {
  for (const transition of ['node', 'pnpm', 'node+pnpm', 'pnpm-downgrade'] as const) {
    test(`actual ${transition} executables with ${viteplus ? 'mise + Vite+' : 'mise + pnpm'} produce frozen-verifiable output`, { timeout: 60_000, skip: ciOnly }, async t => {
      const nodes = tools('node'); const managers = tools('pnpm');
      const previousNode = nodes[0]!;
      const selectedNode = transition.includes('node') ? nodes[1]! : previousNode;
      const previousPnpm = transition === 'pnpm-downgrade' ? managers[1]! : managers[0]!;
      const selectedPnpm = transition === 'node' ? previousPnpm : transition === 'pnpm-downgrade' ? managers[0]! : managers[1]!;
      const f = fixture(t, { '.gitignore': 'node_modules/\n', 'mise.lock': 'initial lock\n' }, { HAS_VITEPLUS: String(viteplus) });
      const registry = await packageRegistry(t, f.root, managers.map(tool => tool.version));
      const runtimeEnv = (node: Tool, manager: Tool) => ({
        ...process.env, ...registry.env, PATH: `${node.install_path}/bin:${manager.install_path}:${process.env.PATH}`,
      });
      const install = (node: Tool, manager: Tool, ...args: string[]) => execFileSync(join(manager.install_path, 'pnpm'), [
        'install', ...args, '--ignore-scripts', '--ignore-pnpmfile', '--pm-on-fail=error',
      ], { cwd: f.repo, env: runtimeEnv(node, manager), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      const project = {
        name: 'real-tool-transition', private: true,
        packageManager: `pnpm@${previousPnpm.version}`, engines: { node: previousNode.version },
        devDependencies: { ordinary: '^1.0.0', ...(viteplus ? { 'vite-plus': '1.0.0', '@vitest/coverage-v8': '5.0.1' } : {}) },
      };
      write(f.repo, 'package.json', JSON.stringify(project, null, 2) + '\n');
      write(f.repo, 'pnpm-workspace.yaml', releaseAgePolicy + 'pmOnFail: error\n' + (viteplus ? 'overrides:\n  vite: npm:@voidzero-dev/vite-plus-core@1.0.0\n  vitest: 5.0.1\n' : ''));
      install(previousNode, previousPnpm, '--no-frozen-lockfile');
      git(f.repo, 'add', '.'); git(f.repo, 'commit', '-m', 'baseline with previous executables');
      project.packageManager = `pnpm@${selectedPnpm.version}` + (!viteplus && transition === 'node' ? `+sha512.${'a'.repeat(128)}` : ''); project.engines.node = selectedNode.version;
      if (viteplus && transition !== 'node') project.devDependencies['vite-plus'] = '1.0.1';
      write(f.repo, 'package.json', JSON.stringify(project, null, 2) + '\n');
      write(f.repo, 'mise.toml', `[tools]\nnode = "${selectedNode.version}"\npnpm = "${selectedPnpm.version}"\n`);
      if (selectedPnpm !== previousPnpm) {
        assert.throws(() => install(selectedNode, selectedPnpm, '--frozen-lockfile', '--offline'), error => {
          assert(error instanceof Error && 'stderr' in error);
          assert.match(String(error.stderr), /ERR_PNPM_FROZEN_LOCKFILE_WITH_OUTDATED_LOCKFILE/);
          return true;
        });
        // Renovate's retained native npm artifact generation is responsible for
        // this phase. The companion actions never repair stale manager metadata.
        install(selectedNode, selectedPnpm, '--lockfile-only', '--no-frozen-lockfile');
      }
      git(f.repo, 'add', '.'); git(f.repo, 'commit', '-m', `selected ${transition}`); git(f.repo, 'push');
      rmSync(join(f.bin, 'pnpm')); symlinkSync(join(selectedPnpm.install_path, 'pnpm'), join(f.bin, 'pnpm'));
      const selected = { ...registry.env, TEST_NODE_HOME: selectedNode.install_path, TEST_PNPM_VERSION: selectedPnpm.version };
      f.update(selected); f.run('push', selected);
      assert.equal(f.runScript('node --version', selected).trim(), `v${selectedNode.version}`);
      assert.equal(f.runScript('pnpm --version', selected).trim(), selectedPnpm.version);
      f.update({ ...selected, VERIFY_ONLY: 'true', NO_CHANGE: '1' });
      assert.equal(f.outputs().changed, 'false');
      assert.equal(JSON.parse(readFileSync(join(f.repo, 'package.json'), 'utf8')).packageManager, project.packageManager);
      install(selectedNode, selectedPnpm, '--frozen-lockfile', '--offline');
      assert.equal(readFileSync(join(f.repo, 'node_modules/ordinary/package.json'), 'utf8').includes('"1.0.0"'), true);
      if (viteplus) {
        const coverage = JSON.parse(readFileSync(join(f.repo, 'node_modules/@vitest/coverage-v8/package.json'), 'utf8'));
        assert.equal(coverage.version, transition === 'node' ? '5.0.1' : '5.0.2');
      }
    });
  }
}

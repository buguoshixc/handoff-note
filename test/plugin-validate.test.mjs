import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { validatePlugin } from '../scripts/validate-plugin.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs = [];

function copyRecursive(src, dest) {
  const stats = statSync(src);
  if (stats.isDirectory()) {
    mkdirSync(dest, { recursive: true });
    for (const entry of readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
    return;
  }
  mkdirSync(path.dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

function clonePluginToTemp() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'handoff-validate-test-'));
  tempDirs.push(dir);
  for (const item of [
    '.antigravity-plugin',
    '.claude-plugin',
    'assets',
    'hooks.json',
    'rules',
    'scripts',
    'skills',
    'README.md',
  ]) {
    copyRecursive(path.join(REPO_ROOT, item), path.join(dir, item));
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('plugin strict validation (Antigravity + Claude Code dual-publish)', () => {
  it('passes with zero errors and zero warnings on the handoff-note repository', () => {
    const report = validatePlugin(REPO_ROOT);
    assert.deepEqual(report.errors, [], `Unexpected errors: ${report.errors.join('; ')}`);
    assert.deepEqual(report.warnings, [], `Unexpected warnings: ${report.warnings.join('; ')}`);
    assert.equal(report.ok, true);
  });

  it('includes all required dual-publish plugin deliverables', () => {
    for (const rel of [
      '.antigravity-plugin/plugin.json',
      '.claude-plugin/plugin.json',
      'hooks.json',
      'rules/AGENTS.md',
      'skills/handoff/SKILL.md',
      'skills/resume-handoff/SKILL.md',
      'scripts/handoff-helper.mjs',
      'assets/logo.svg',
      'README.md',
      'LICENSE',
    ]) {
      assert.equal(existsSync(path.join(REPO_ROOT, rel)), true, `Missing deliverable: ${rel}`);
    }
  });

  it('rejects forbidden displayName prefix, unknown manifest fields, and ${PLUGIN_ROOT} in hooks.json', () => {
    const dir = clonePluginToTemp();

    const manifestPath = path.join(dir, '.antigravity-plugin', 'plugin.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    manifest.displayName = 'Antigravity Handoff Plugin';
    manifest.unknownField = true;
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const hooksPath = path.join(dir, 'hooks.json');
    writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          'bad-hook': {
            SessionStart: [
              { type: 'command', command: 'node ${PLUGIN_ROOT}/scripts/handoff-helper.mjs' },
            ],
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const report = validatePlugin(dir);
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((e) => e.includes('unknown top-level property')));
    assert.ok(report.errors.some((e) => e.includes('must not start with Antigravity')));
    assert.ok(report.errors.some((e) => e.includes('must not end with Plugin')));
    assert.ok(report.errors.some((e) => e.includes('${PLUGIN_ROOT}')));
  });

  it('warns on multi-tool root files that would fail agy plugin validate --strict', () => {
    const dir = clonePluginToTemp();
    writeFileSync(path.join(dir, 'plugin.json'), '{"name":"handoff-note"}\n', 'utf8');
    const report = validatePlugin(dir);
    assert.equal(report.ok, false);
    assert.ok(report.warnings.some((w) => w.includes('plugin.json')));
  });
});

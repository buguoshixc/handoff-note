import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  archiveHandoff,
  checkHandoff,
  collectGitSnapshot,
  detectDrift,
  handleSessionStart,
  markHandoffStatus,
  parseHandoffMarkdown,
  readHandoff,
  reconcileModifiedFiles,
  writeHandoff,
} from '../scripts/handoff-helper.mjs';

const HELPER_PATH = fileURLToPath(new URL('../scripts/handoff-helper.mjs', import.meta.url));
const tempDirs = [];

function makeTempDir(prefix = 'handoff-note-test-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(cwd, { withCommit = true } = {}) {
  git(cwd, ['init', '-b', 'main']);
  git(cwd, ['config', 'user.name', 'Test User']);
  git(cwd, ['config', 'user.email', 'test@example.com']);
  if (withCommit) {
    writeFileSync(path.join(cwd, 'README.tmp.md'), '# temp repo\n', 'utf8');
    git(cwd, ['add', 'README.tmp.md']);
    git(cwd, ['commit', '-m', 'initial commit']);
  }
}

function runHelperCli(args, { input = '' } = {}) {
  const stdout = execFileSync(process.execPath, [HELPER_PATH, ...args], {
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return JSON.parse(stdout);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('handoff-helper core write, parse, and archive', () => {
  it('writes an English handoff note with structured confirmed/rejected decisions and parses all 5 sections', () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    writeFileSync(path.join(dir, 'src.mjs'), 'export const x = 1;\n', 'utf8');

    const writeResult = writeHandoff(dir, {
      title: 'Deduplicate refresh calls',
      goal: 'Share a single in-flight OAuth refresh promise per account.',
      confirmedDecisions: ['Use an in-memory Map cleared in finally.'],
      rejectedApproaches: [
        {
          approach: 'File lock under /tmp',
          reason: 'Fails on Windows runners and adds disk overhead.',
        },
      ],
      modifiedFiles: [{ path: 'src.mjs', note: 'Initial implementation' }],
      nextAction: '```bash\n# Run unit tests first\nnode --test\n```',
    });

    assert.equal(writeResult.ok, true);
    assert.equal(writeResult.status, 'active');
    assert.equal(writeResult.language, 'en');
    assert.equal(writeResult.archivedTo, null);
    assert.equal(existsSync(path.join(dir, '.agents', 'handoff.md')), true);
    assert.ok(writeResult.gitignoreWarning);

    const parsed = readHandoff(dir);
    assert.equal(parsed.exists, true);
    assert.equal(parsed.valid, true);
    assert.deepEqual(parsed.missingSections, []);
    assert.equal(parsed.frontmatter.status, 'active');
    assert.equal(parsed.frontmatter.schema_version, 1);
    assert.equal(parsed.frontmatter.language, 'en');
    assert.equal(parsed.frontmatter.branch, 'main');
    assert.equal(parsed.frontmatter.dirty_count, 1);
    assert.deepEqual(parsed.frontmatter.dirty_files, ['src.mjs']);
    assert.match(parsed.sections.decisions, /Confirmed Decisions/);
    assert.match(parsed.sections.decisions, /Rejected Approaches/);
    assert.match(parsed.sections.decisions, /Fails on Windows runners/);
    assert.match(parsed.sections.modifiedFiles, /`src\.mjs` \[git: \?\?\]/);
    // Verify `# Run unit tests first` inside fenced bash block did NOT truncate nextAction!
    assert.match(parsed.sections.nextAction, /# Run unit tests first/);
    assert.match(parsed.sections.nextAction, /node --test/);
  });

  it('auto-detects Chinese language and round-trips Chinese 5-section headings', () => {
    const dir = makeTempDir();

    const res = writeHandoff(dir, {
      goal: '修复长会话切换后丢失上下文的问题',
      confirmedDecisions: ['使用单文件 .agents/handoff.md 保存状态'],
      rejectedApproaches: [{ approach: '引入 SQLite', reason: '违背零依赖原则' }],
      modifiedFiles: ['scripts/handoff-helper.mjs'],
      nextAction: '运行 npm test 验证所有用例通过',
    });

    assert.equal(res.language, 'zh');
    assert.equal(res.git.available, false);
    assert.equal(res.gitignoreWarning, null);

    const parsed = readHandoff(dir);
    assert.equal(parsed.valid, true);
    assert.deepEqual(parsed.missingSections, []);
    assert.match(parsed.raw, /## 当前目标/);
    assert.match(parsed.raw, /## 已确认决策与已否决方案/);
    assert.match(parsed.raw, /## 已改文件/);
    assert.match(parsed.raw, /## 未解阻塞点/);
    assert.match(parsed.raw, /## 下次开工的第一条明确动作/);
    assert.match(parsed.sections.modifiedFiles, /\[unverified\]/);
    assert.equal(parsed.sections.blockers, '无');
  });

  it('archives existing handoff notes with collision-safe ASCII filenames on repeated writes', () => {
    const dir = makeTempDir();

    writeHandoff(dir, {
      title: 'First: 中文标题 & symbols!',
      goal: 'First goal',
      decisions: 'Decision 1',
      nextAction: 'Step 1',
    });

    const second = writeHandoff(dir, {
      title: 'Second handoff',
      goal: 'Second goal',
      decisions: 'Decision 2',
      nextAction: 'Step 2',
    });
    assert.ok(second.archivedTo);
    assert.equal(existsSync(second.archivedTo), true);

    const third = writeHandoff(dir, {
      title: 'Second handoff',
      goal: 'Third goal',
      decisions: 'Decision 3',
      nextAction: 'Step 3',
    });
    assert.ok(third.archivedTo);
    assert.notEqual(third.archivedTo, second.archivedTo);

    const archiveDir = path.join(dir, '.agents', 'handoff-archive');
    const archives = readdirSync(archiveDir);
    assert.equal(archives.length, 2);
    for (const fileName of archives) {
      assert.match(fileName, /^[0-9]{8}-[0-9]{6}-[a-z0-9-]+\.md$/);
    }

    const firstArchivedContent = readFileSync(second.archivedTo, 'utf8');
    assert.match(firstArchivedContent, /First goal/);
  });

  it('handles fenced headings with ~~~ and CRLF line endings during parsing', () => {
    const markdown = [
      '---',
      'schema_version: 1',
      'status: active',
      'title: "CRLF test"',
      'language: en',
      'created_at: "2026-12-02T00:00:00.000Z"',
      'updated_at: "2026-12-02T00:00:00.000Z"',
      'git_available: false',
      'branch: ""',
      'head: ""',
      'dirty_count: 0',
      'dirty_files: []',
      '---',
      '',
      '## Current Goal',
      'Goal body',
      '',
      '## Confirmed Decisions & Rejected Approaches',
      '~~~md',
      '## Not a real section',
      '~~~',
      '',
      '## Modified Files',
      'None',
      '',
      '## Open Blockers',
      'None',
      '',
      '## Next First Action',
      'Run tests',
      '',
    ].join('\r\n');

    const parsed = parseHandoffMarkdown(markdown);
    assert.equal(parsed.valid, true);
    assert.match(parsed.sections.decisions, /## Not a real section/);
    assert.equal(parsed.sections.nextAction, 'Run tests');
  });
});

describe('git snapshot, file reconciliation, gitignore safety, and drift detection', () => {
  it('excludes .agents/handoff* from dirty files and cross-checks reported vs actual git files', () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    // Modify committed file, add unmentioned untracked file, and create handoff state files
    writeFileSync(path.join(dir, 'README.tmp.md'), '# modified\n', 'utf8');
    writeFileSync(path.join(dir, 'unmentioned.js'), 'console.log(1);\n', 'utf8');
    mkdirSync(path.join(dir, '.agents', 'handoff-archive'), { recursive: true });
    writeFileSync(path.join(dir, '.agents', 'handoff-archive', 'old.md'), 'old\n', 'utf8');

    const result = writeHandoff(dir, {
      goal: 'Verify git cross-check',
      decisions: 'Keep reconciliation strict',
      modifiedFiles: [
        { path: 'README.tmp.md', note: 'Updated intro' },
        { path: 'already-committed.txt', note: 'Committed earlier' },
      ],
      nextAction: 'Inspect diff',
    });

    assert.deepEqual(result.git.dirtyFiles.sort(), ['README.tmp.md', 'unmentioned.js']);
    assert.deepEqual(result.reconciliation.matched, ['README.tmp.md']);
    assert.deepEqual(result.reconciliation.addedFromGit, ['unmentioned.js']);
    assert.deepEqual(result.reconciliation.cleanOrCommitted, ['already-committed.txt']);

    // Ensure .gitignore was NOT silently created or modified
    assert.equal(existsSync(path.join(dir, '.gitignore')), false);
    assert.ok(result.gitignoreWarning);

    // Once user opts in to ignoring .agents/handoff.md, gitignoreWarning clears
    writeFileSync(path.join(dir, '.gitignore'), '.agents/handoff.md\n.agents/handoff-archive/\n', 'utf8');
    const second = writeHandoff(dir, {
      goal: 'Verify warning clears when ignored',
      decisions: 'User opted into gitignore',
      modifiedFiles: [],
      nextAction: 'Continue',
    });
    assert.equal(second.gitignoreWarning, null);
  });

  it('handles unborn git repository with zero commits without failing', () => {
    const dir = makeTempDir();
    initGitRepo(dir, { withCommit: false });
    writeFileSync(path.join(dir, 'draft.txt'), 'hello\n', 'utf8');

    const snapshot = collectGitSnapshot(dir);
    assert.equal(snapshot.available, true);
    assert.equal(snapshot.isRepo, true);
    assert.equal(snapshot.branch, 'main');
    assert.equal(snapshot.head, '');
    assert.deepEqual(snapshot.dirtyFiles, ['draft.txt']);
  });

  it('detects branch switches, new commits, new dirty files, and resolved dirty files', () => {
    const dir = makeTempDir();
    initGitRepo(dir);
    writeFileSync(path.join(dir, 'work.txt'), 'v1\n', 'utf8');

    writeHandoff(dir, {
      goal: 'Track drift accurately',
      decisions: 'Store branch/head/dirty_files snapshot',
      modifiedFiles: ['work.txt'],
      nextAction: 'Commit work.txt',
    });

    // No drift immediately after write
    const cleanCheck = checkHandoff(dir);
    assert.equal(cleanCheck.drift.hasDrift, false);

    // Commit work.txt, create a new untracked file, and switch branch
    git(dir, ['add', 'work.txt']);
    git(dir, ['commit', '-m', 'save work']);
    git(dir, ['checkout', '-b', 'feat/next']);
    writeFileSync(path.join(dir, 'extra.txt'), 'new dirty\n', 'utf8');

    const drifted = checkHandoff(dir);
    assert.equal(drifted.drift.hasDrift, true);
    assert.equal(drifted.drift.branchChanged, true);
    assert.equal(drifted.drift.headChanged, true);
    assert.equal(drifted.drift.commitsSince, 1);
    assert.deepEqual(drifted.drift.newDirtyFiles, ['extra.txt']);
    assert.deepEqual(drifted.drift.resolvedDirtyFiles, ['work.txt']);
    assert.ok(drifted.drift.summary.length >= 3);
  });

  it('reconcileModifiedFiles handles pure unit inputs cleanly', () => {
    const rec = reconcileModifiedFiles(
      [{ path: './a.js', note: 'edited' }, 'clean.js'],
      {
        available: true,
        dirtyFiles: ['a.js', 'b.js'],
        dirtyStatuses: { 'a.js': 'M', 'b.js': 'A' },
      },
    );
    assert.deepEqual(rec.matched, ['a.js']);
    assert.deepEqual(rec.cleanOrCommitted, ['clean.js']);
    assert.deepEqual(rec.addedFromGit, ['b.js']);
    assert.equal(rec.entries.find((e) => e.path === 'b.js')?.badge, '[git-unmentioned: A]');
  });

  it('detectDrift degrades cleanly when git is unavailable', () => {
    const drift = detectDrift(
      { branch: 'main', head: 'abc1234', dirty_files: [] },
      { available: false, isRepo: false, branch: '', head: '', dirtyFiles: [] },
    );
    assert.equal(drift.hasDrift, false);
    assert.match(drift.summary[0], /Git is unavailable/i);
  });
});

describe('lifecycle state machine and dual-client SessionStart hooks', () => {
  it('transitions active -> resumed -> archived(completed) and silences SessionStart afterwards', () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    writeHandoff(dir, {
      title: 'Migrate billing webhook',
      goal: 'Finish webhook signature verification',
      decisions: 'Use timingSafeEqual',
      nextAction: 'Run webhook integration tests',
    });

    // Antigravity SessionStart output for active handoff
    const agyActive = handleSessionStart({
      client: 'antigravity',
      stdinText: JSON.stringify({
        hookEventName: 'SessionStart',
        workspacePaths: [dir],
      }),
    });
    assert.ok(agyActive.injectSteps?.[0]?.systemMessage?.systemMessage);
    assert.match(
      agyActive.injectSteps[0].systemMessage.systemMessage,
      /active handoff note/i,
    );
    assert.match(
      agyActive.injectSteps[0].systemMessage.systemMessage,
      /\/resume-handoff/,
    );

    // Claude Code SessionStart auto-detected from snake_case stdin
    const claudeActive = handleSessionStart({
      stdinText: JSON.stringify({
        hook_event_name: 'SessionStart',
        session_id: 'sess-123',
        cwd: dir,
      }),
    });
    assert.equal(claudeActive.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(
      claudeActive.hookSpecificOutput?.additionalContext ?? '',
      /Migrate billing webhook/,
    );

    // Mark as resumed without altering body
    const beforeBody = readFileSync(path.join(dir, '.agents', 'handoff.md'), 'utf8').split('---')[2];
    const marked = markHandoffStatus(dir, 'resumed');
    assert.equal(marked.ok, true);
    assert.equal(marked.status, 'resumed');
    const afterBody = readFileSync(path.join(dir, '.agents', 'handoff.md'), 'utf8').split('---')[2];
    assert.equal(afterBody, beforeBody);

    // Resumed note still triggers SessionStart with resumed status
    const agyResumed = handleSessionStart({ client: 'antigravity', cwd: dir });
    assert.match(
      agyResumed.injectSteps[0].systemMessage.systemMessage,
      /resumed handoff note/i,
    );

    // Completed status suppresses SessionStart
    markHandoffStatus(dir, 'completed');
    assert.deepEqual(handleSessionStart({ client: 'antigravity', cwd: dir }), {});
    assert.deepEqual(handleSessionStart({ client: 'claude', cwd: dir }), {});

    // Archive removes active file and preserves it in archive directory
    markHandoffStatus(dir, 'resumed');
    const archived = archiveHandoff(dir, { reason: 'completed' });
    assert.equal(archived.ok, true);
    assert.equal(archived.archived, true);
    assert.equal(existsSync(path.join(dir, '.agents', 'handoff.md')), false);
    assert.equal(existsSync(archived.archivedTo), true);
    assert.match(readFileSync(archived.archivedTo, 'utf8'), /status: completed/);

    // No active handoff -> silent {}
    assert.deepEqual(handleSessionStart({ client: 'antigravity', cwd: dir }), {});
    assert.deepEqual(handleSessionStart({ client: 'claude', cwd: dir }), {});
  });

  it('never fails on malformed stdin during SessionStart', () => {
    const dir = makeTempDir();
    const res = handleSessionStart({
      client: 'antigravity',
      stdinText: '{not valid json',
      cwd: dir,
    });
    assert.deepEqual(res, {});
  });

  it('supports end-to-end CLI subcommands (write, check, mark, session-start, archive)', () => {
    const dir = makeTempDir();
    initGitRepo(dir);

    const writeOut = runHelperCli(['write', '--cwd', dir], {
      input: JSON.stringify({
        goal: 'CLI E2E verification',
        decisions: 'Avoid external deps',
        nextAction: 'Run CLI check',
      }),
    });
    assert.equal(writeOut.ok, true);

    const checkOut = runHelperCli(['check', '--cwd', dir]);
    assert.equal(checkOut.exists, true);
    assert.equal(checkOut.valid, true);

    const hookOut = runHelperCli(['session-start', '--client', 'claude'], {
      input: JSON.stringify({ cwd: dir, session_id: 'cli-test' }),
    });
    assert.equal(hookOut.hookSpecificOutput.hookEventName, 'SessionStart');

    const markOut = runHelperCli(['mark', '--status', 'resumed', '--cwd', dir]);
    assert.equal(markOut.status, 'resumed');

    const archiveOut = runHelperCli(['archive', '--reason', 'completed', '--cwd', dir]);
    assert.equal(archiveOut.archived, true);
  });
});

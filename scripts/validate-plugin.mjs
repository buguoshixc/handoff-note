#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ANTIGRAVITY_SCHEMA_URL = 'https://antigravity.google/schemas/v1/plugin.json';
const ANTIGRAVITY_ALLOWED_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'display_name',
  'description',
  'version',
  'disabled',
  'logo',
  'suggestedPrompts',
  'suggested_prompts',
  'skills',
  'author',
  'homepage',
  'repository',
  'license',
  'keywords',
  'extensions',
]);
const AUTHOR_ALLOWED_KEYS = new Set(['name', 'email', 'url']);
const KEBAB_CASE_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const FORBIDDEN_PREFIX_RE = /^(antigravity|gemini|claude|cursor)\b/i;
const FORBIDDEN_SUFFIX_RE = /\b(plugin|mcp)$/i;
const RELATIVE_LOGO_RE =
  /^(?![A-Za-z][A-Za-z0-9+.-]*:)(?!\/)\S.*\.([Pp][Nn][Gg]|[Ss][Vv][Gg]|[Jj][Pp][Ee]?[Gg]|[Ww][Ee][Bb][Pp])$/;
const FLAT_HOOK_EVENTS = new Set(['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']);
const GROUPED_HOOK_EVENTS = new Set(['PreToolUse', 'PostToolUse']);
const KNOWN_HOOK_EVENTS = new Set([...FLAT_HOOK_EVENTS, ...GROUPED_HOOK_EVENTS]);

function readJson(filePath, findings, label) {
  if (!existsSync(filePath)) {
    findings.errors.push(`Missing required file: ${label}`);
    return null;
  }
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    findings.errors.push(`Invalid JSON in ${label}: ${error.message}`);
    return null;
  }
}

function parseSimpleFrontmatter(content) {
  const normalized = content.replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return null;

  let endIndex = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      endIndex = i;
      break;
    }
  }
  if (endIndex === -1) return null;

  const data = {};
  const fmLines = lines.slice(1, endIndex);
  for (let i = 0; i < fmLines.length; i += 1) {
    const line = fmLines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, key, rawValue] = match;
    const trimmed = rawValue.trim();

    if (/^[|>][-+]?$/.test(trimmed)) {
      const collected = [];
      let j = i + 1;
      while (j < fmLines.length && (!fmLines[j].trim() || /^\s+/.test(fmLines[j]))) {
        collected.push(fmLines[j].trim());
        j += 1;
      }
      data[key] = collected.filter(Boolean).join(' ');
      i = j - 1;
      continue;
    }

    if (!trimmed) {
      const items = [];
      let j = i + 1;
      while (j < fmLines.length && /^\s*-\s+/.test(fmLines[j])) {
        items.push(fmLines[j].replace(/^\s*-\s+/, '').trim());
        j += 1;
      }
      if (items.length > 0) {
        data[key] = items;
        i = j - 1;
        continue;
      }
      data[key] = '';
      continue;
    }

    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      data[key] = trimmed
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      continue;
    }

    data[key] = trimmed.replace(/^["']|["']$/g, '');
  }

  return data;
}

function validateRelativeScriptReference(command, rootDir, findings, context) {
  const match = /\B\.\/([A-Za-z0-9_./-]+\.(?:mjs|js|cjs|sh|ps1|py))/.exec(command);
  if (!match) return;
  const scriptPath = path.join(rootDir, match[1]);
  if (!existsSync(scriptPath)) {
    findings.errors.push(`${context}: referenced script does not exist: ./${match[1]}`);
  }
}

function validateClaudeScriptReference(command, rootDir, findings, context) {
  const match = /\$\{CLAUDE_PLUGIN_ROOT\}\/([A-Za-z0-9_./-]+\.(?:mjs|js|cjs|sh|ps1|py))/.exec(
    command,
  );
  if (!match) {
    findings.warnings.push(
      `${context}: command should reference scripts via \${CLAUDE_PLUGIN_ROOT}/...`,
    );
    return;
  }
  const scriptPath = path.join(rootDir, match[1]);
  if (!existsSync(scriptPath)) {
    findings.errors.push(`${context}: referenced script does not exist: ${match[1]}`);
  }
}

function validateAntigravityManifest(rootDir, findings) {
  const manifestPath = path.join(rootDir, '.antigravity-plugin', 'plugin.json');
  const manifest = readJson(manifestPath, findings, '.antigravity-plugin/plugin.json');
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return null;

  for (const key of Object.keys(manifest)) {
    if (!ANTIGRAVITY_ALLOWED_KEYS.has(key)) {
      findings.errors.push(
        `.antigravity-plugin/plugin.json: unknown top-level property "${key}" (schema forbids additionalProperties)`,
      );
    }
  }

  if (manifest.$schema !== ANTIGRAVITY_SCHEMA_URL) {
    findings.warnings.push(
      `.antigravity-plugin/plugin.json: "$schema" should be "${ANTIGRAVITY_SCHEMA_URL}"`,
    );
  }

  if (typeof manifest.name !== 'string' || !KEBAB_CASE_RE.test(manifest.name)) {
    findings.errors.push(
      '.antigravity-plugin/plugin.json: "name" must be lowercase kebab-case',
    );
  }

  if (typeof manifest.displayName !== 'string' || !manifest.displayName.trim()) {
    findings.warnings.push('.antigravity-plugin/plugin.json: missing "displayName"');
  } else {
    if (FORBIDDEN_PREFIX_RE.test(manifest.displayName.trim())) {
      findings.errors.push(
        `.antigravity-plugin/plugin.json: "displayName" must not start with Antigravity/Gemini/Claude/Cursor ("${manifest.displayName}")`,
      );
    }
    if (FORBIDDEN_SUFFIX_RE.test(manifest.displayName.trim())) {
      findings.errors.push(
        `.antigravity-plugin/plugin.json: "displayName" must not end with Plugin/MCP ("${manifest.displayName}")`,
      );
    }
  }

  if (typeof manifest.version !== 'string' || !/^\d+\.\d+\.\d+/.test(manifest.version)) {
    findings.warnings.push('.antigravity-plugin/plugin.json: "version" should be semver');
  }

  if (typeof manifest.description !== 'string' || !manifest.description.trim()) {
    findings.errors.push('.antigravity-plugin/plugin.json: missing "description"');
  } else {
    const len = manifest.description.length;
    if (len < 120 || len > 160) {
      findings.warnings.push(
        `.antigravity-plugin/plugin.json: "description" length is ${len} chars (target: 120–160 chars)`,
      );
    }
  }

  if (!Array.isArray(manifest.suggestedPrompts) || manifest.suggestedPrompts.length === 0) {
    findings.warnings.push('.antigravity-plugin/plugin.json: missing "suggestedPrompts"');
  } else {
    if (manifest.suggestedPrompts.length > 3) {
      findings.errors.push(
        `.antigravity-plugin/plugin.json: "suggestedPrompts" has ${manifest.suggestedPrompts.length} items (max: 3)`,
      );
    }
    for (const [idx, prompt] of manifest.suggestedPrompts.entries()) {
      if (typeof prompt !== 'string' || !prompt.trim()) {
        findings.errors.push(
          `.antigravity-plugin/plugin.json: suggestedPrompts[${idx}] must be a non-empty string`,
        );
      }
    }
  }

  if (typeof manifest.logo !== 'string' || !RELATIVE_LOGO_RE.test(manifest.logo)) {
    findings.warnings.push('.antigravity-plugin/plugin.json: "logo" must be a relative image path');
  } else {
    const logoPath = path.join(rootDir, manifest.logo);
    if (!existsSync(logoPath)) {
      findings.errors.push(
        `.antigravity-plugin/plugin.json: logo file does not exist: ${manifest.logo}`,
      );
    } else if (manifest.logo.toLowerCase().endsWith('.svg')) {
      const svg = readFileSync(logoPath, 'utf8');
      if (!/<svg\b[^>]*width="128"[^>]*height="128"/i.test(svg) || !/viewBox="0 0 128 128"/i.test(svg)) {
        findings.warnings.push(
          `${manifest.logo}: SVG logo should specify width="128" height="128" viewBox="0 0 128 128"`,
        );
      }
    }
  }

  if (manifest.author !== undefined) {
    if (typeof manifest.author === 'object' && manifest.author !== null && !Array.isArray(manifest.author)) {
      for (const key of Object.keys(manifest.author)) {
        if (!AUTHOR_ALLOWED_KEYS.has(key)) {
          findings.errors.push(
            `.antigravity-plugin/plugin.json: unknown author property "${key}"`,
          );
        }
      }
    } else if (typeof manifest.author !== 'string') {
      findings.errors.push('.antigravity-plugin/plugin.json: "author" must be a string or object');
    }
  }

  if (manifest.repository !== undefined && typeof manifest.repository !== 'string') {
    findings.errors.push(
      '.antigravity-plugin/plugin.json: "repository" must be a string URL per official schema',
    );
  }
  if (manifest.homepage !== undefined && typeof manifest.homepage !== 'string') {
    findings.errors.push('.antigravity-plugin/plugin.json: "homepage" must be a string URL');
  }

  return manifest;
}

function validateClaudeManifest(rootDir, agyManifest, findings) {
  const manifestPath = path.join(rootDir, '.claude-plugin', 'plugin.json');
  const manifest = readJson(manifestPath, findings, '.claude-plugin/plugin.json');
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return;

  if (typeof manifest.name !== 'string' || !KEBAB_CASE_RE.test(manifest.name)) {
    findings.errors.push('.claude-plugin/plugin.json: "name" must be lowercase kebab-case');
  }
  if (agyManifest && manifest.name !== agyManifest.name) {
    findings.errors.push(
      `.claude-plugin/plugin.json: "name" (${manifest.name}) does not match .antigravity-plugin/plugin.json (${agyManifest.name})`,
    );
  }
  if (agyManifest && manifest.version !== agyManifest.version) {
    findings.warnings.push(
      `.claude-plugin/plugin.json: "version" (${manifest.version}) differs from .antigravity-plugin/plugin.json (${agyManifest.version})`,
    );
  }

  if (manifest.hooks !== undefined) {
    if (typeof manifest.hooks === 'string') {
      const target = path.join(rootDir, manifest.hooks);
      if (!existsSync(target)) {
        findings.errors.push(`.claude-plugin/plugin.json: hooks file not found: ${manifest.hooks}`);
      }
    } else if (typeof manifest.hooks === 'object' && manifest.hooks !== null && !Array.isArray(manifest.hooks)) {
      for (const [eventName, groups] of Object.entries(manifest.hooks)) {
        if (!Array.isArray(groups)) {
          findings.errors.push(`.claude-plugin/plugin.json: hooks.${eventName} must be an array`);
          continue;
        }
        for (const [groupIdx, group] of groups.entries()) {
          if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) {
            findings.errors.push(
              `.claude-plugin/plugin.json: hooks.${eventName}[${groupIdx}].hooks must be an array`,
            );
            continue;
          }
          for (const [handlerIdx, handler] of group.hooks.entries()) {
            if (typeof handler?.command !== 'string' || !handler.command.trim()) {
              findings.errors.push(
                `.claude-plugin/plugin.json: hooks.${eventName}[${groupIdx}].hooks[${handlerIdx}] missing command`,
              );
            } else {
              validateClaudeScriptReference(
                handler.command,
                rootDir,
                findings,
                `.claude-plugin/plugin.json hooks.${eventName}[${groupIdx}].hooks[${handlerIdx}]`,
              );
            }
          }
        }
      }
    } else {
      findings.errors.push('.claude-plugin/plugin.json: "hooks" must be a path string or object');
    }
  }
}

function validateStrictRepoHygiene(rootDir, findings) {
  const shadowedOrForeignPaths = [
    'plugin.json',
    'AGENTS.md',
    'GEMINI.md',
    '.mcp.json',
    'mcp.json',
    path.join('hooks', 'hooks.json'),
    'commands',
  ];
  for (const rel of shadowedOrForeignPaths) {
    if (existsSync(path.join(rootDir, rel))) {
      findings.warnings.push(
        `Multi-tool warning risk for \`agy plugin validate --strict\`: unexpected path "${rel.replace(/\\/g, '/')}"`,
      );
    }
  }
}

function validateHooksJson(rootDir, findings) {
  const hooksPath = path.join(rootDir, 'hooks.json');
  if (!existsSync(hooksPath)) return;

  const hooks = readJson(hooksPath, findings, 'hooks.json');
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return;

  for (const [hookName, spec] of Object.entries(hooks)) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      findings.errors.push(`hooks.json: "${hookName}" must be a hook object`);
      continue;
    }
    if (KNOWN_HOOK_EVENTS.has(hookName)) {
      findings.errors.push(
        `hooks.json: top-level key "${hookName}" looks like an event name; Antigravity requires wrapping events inside a named hook object`,
      );
      continue;
    }

    for (const [key, value] of Object.entries(spec)) {
      if (key === 'enabled') {
        if (typeof value !== 'boolean') {
          findings.errors.push(`hooks.json: ${hookName}.enabled must be boolean`);
        }
        continue;
      }
      if (!KNOWN_HOOK_EVENTS.has(key)) {
        findings.warnings.push(`hooks.json: unknown event "${key}" under "${hookName}"`);
        continue;
      }
      if (!Array.isArray(value)) {
        findings.errors.push(`hooks.json: ${hookName}.${key} must be an array`);
        continue;
      }

      if (FLAT_HOOK_EVENTS.has(key)) {
        for (const [idx, handler] of value.entries()) {
          if (handler && typeof handler === 'object' && ('matcher' in handler || 'hooks' in handler)) {
            findings.errors.push(
              `hooks.json: ${hookName}.${key}[${idx}] must be a flat handler object (no matcher/hooks wrapper)`,
            );
            continue;
          }
          if (typeof handler?.command !== 'string' || !handler.command.trim()) {
            findings.errors.push(`hooks.json: ${hookName}.${key}[${idx}] missing "command"`);
            continue;
          }
          if (/\$\{PLUGIN_ROOT\}|\$\{CLAUDE_PLUGIN_ROOT\}/.test(handler.command)) {
            findings.errors.push(
              `hooks.json: ${hookName}.${key}[${idx}] must use a relative path instead of \${PLUGIN_ROOT}`,
            );
          }
          validateRelativeScriptReference(
            handler.command,
            rootDir,
            findings,
            `hooks.json ${hookName}.${key}[${idx}]`,
          );
        }
      } else if (GROUPED_HOOK_EVENTS.has(key)) {
        for (const [idx, group] of value.entries()) {
          if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) {
            findings.errors.push(
              `hooks.json: ${hookName}.${key}[${idx}] must be a matcher group with a "hooks" array`,
            );
            continue;
          }
          for (const [hIdx, handler] of group.hooks.entries()) {
            if (typeof handler?.command !== 'string' || !handler.command.trim()) {
              findings.errors.push(
                `hooks.json: ${hookName}.${key}[${idx}].hooks[${hIdx}] missing "command"`,
              );
              continue;
            }
            if (/\$\{PLUGIN_ROOT\}|\$\{CLAUDE_PLUGIN_ROOT\}/.test(handler.command)) {
              findings.errors.push(
                `hooks.json: ${hookName}.${key}[${idx}].hooks[${hIdx}] must use a relative path instead of \${PLUGIN_ROOT}`,
              );
            }
            validateRelativeScriptReference(
              handler.command,
              rootDir,
              findings,
              `hooks.json ${hookName}.${key}[${idx}].hooks[${hIdx}]`,
            );
          }
        }
      }
    }
  }
}

function validateSkills(rootDir, findings) {
  const skillsDir = path.join(rootDir, 'skills');
  if (!existsSync(skillsDir)) {
    findings.errors.push('Missing skills/ directory');
    return;
  }

  const dirs = readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  if (dirs.length === 0) {
    findings.errors.push('skills/ contains no skill subdirectories');
    return;
  }

  for (const dir of dirs) {
    const skillMd = path.join(skillsDir, dir.name, 'SKILL.md');
    if (!existsSync(skillMd)) {
      findings.errors.push(`skills/${dir.name}: missing SKILL.md`);
      continue;
    }
    const content = readFileSync(skillMd, 'utf8');
    const fm = parseSimpleFrontmatter(content);
    if (!fm) {
      findings.errors.push(`skills/${dir.name}/SKILL.md: missing YAML frontmatter`);
      continue;
    }
    if (fm.name !== dir.name) {
      findings.errors.push(
        `skills/${dir.name}/SKILL.md: frontmatter name "${fm.name ?? ''}" must match parent directory "${dir.name}"`,
      );
    }
    if (typeof fm.description !== 'string' || !fm.description.trim()) {
      findings.errors.push(`skills/${dir.name}/SKILL.md: missing frontmatter description`);
    }
  }
}

function validateRules(rootDir, findings) {
  const rulesDir = path.join(rootDir, 'rules');
  if (!existsSync(rulesDir)) return;

  const files = readdirSync(rulesDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.md'))
    .map((d) => d.name);

  for (const fileName of files) {
    const filePath = path.join(rulesDir, fileName);
    const content = readFileSync(filePath, 'utf8');
    const size = statSync(filePath).size;
    if (size > 24000) {
      findings.warnings.push(`rules/${fileName}: size ${size} bytes exceeds 24,000 byte limit`);
    }

    const fm = parseSimpleFrontmatter(content);
    if (fileName === 'AGENTS.md' || fileName === 'GEMINI.md') {
      if (fm !== null) {
        findings.errors.push(`rules/${fileName}: must NOT contain YAML frontmatter`);
      }
      continue;
    }

    if (fm && fm.globs !== undefined && Array.isArray(fm.globs)) {
      findings.errors.push(
        `rules/${fileName}: "globs" must be a comma-separated string, never a YAML array`,
      );
    }
  }
}

function validateReadme(rootDir, findings) {
  const readmePath = path.join(rootDir, 'README.md');
  if (!existsSync(readmePath)) {
    findings.warnings.push('Missing README.md');
    return;
  }
  const content = readFileSync(readmePath, 'utf8');
  if (!content.trim()) {
    findings.warnings.push('README.md is empty');
    return;
  }
  if (!/[\u3400-\u9fff]/.test(content) || !/[A-Za-z]{4,}/.test(content)) {
    findings.warnings.push('README.md should include both English and Chinese documentation');
  }
}

export function validatePlugin(rootDir = process.cwd()) {
  const resolvedRoot = path.resolve(rootDir);
  const findings = { errors: [], warnings: [] };

  const agyManifest = validateAntigravityManifest(resolvedRoot, findings);
  validateClaudeManifest(resolvedRoot, agyManifest, findings);
  validateStrictRepoHygiene(resolvedRoot, findings);
  validateHooksJson(resolvedRoot, findings);
  validateSkills(resolvedRoot, findings);
  validateRules(resolvedRoot, findings);
  validateReadme(resolvedRoot, findings);

  return {
    ok: findings.errors.length === 0 && findings.warnings.length === 0,
    root: resolvedRoot,
    errors: findings.errors,
    warnings: findings.warnings,
  };
}

function isDirectExecution() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const a = realpathSync(fileURLToPath(import.meta.url));
    const b = realpathSync(path.resolve(entry));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const targetDir = process.argv[2] ?? process.cwd();
  const report = validatePlugin(targetDir);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.ok) {
    process.exitCode = 1;
  }
}

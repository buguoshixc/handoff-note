#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ACTIVE_RELATIVE_PATH = '.agents/handoff.md';
const ARCHIVE_RELATIVE_DIR = '.agents/handoff-archive';
const SCHEMA_VERSION = 1;
const VALID_STATUSES = Object.freeze(['active', 'resumed', 'completed']);
const CJK_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]/;

const SECTION_DEFINITIONS = Object.freeze([
  Object.freeze({ key: 'currentGoal', en: 'Current Goal', zh: '当前目标' }),
  Object.freeze({
    key: 'decisions',
    en: 'Confirmed Decisions & Rejected Approaches',
    zh: '已确认决策与已否决方案',
  }),
  Object.freeze({ key: 'modifiedFiles', en: 'Modified Files', zh: '已改文件' }),
  Object.freeze({ key: 'blockers', en: 'Open Blockers', zh: '未解阻塞点' }),
  Object.freeze({ key: 'nextAction', en: 'Next First Action', zh: '下次开工的第一条明确动作' }),
]);

const SECTION_LOOKUP = new Map();
for (const definition of SECTION_DEFINITIONS) {
  SECTION_LOOKUP.set(normalizeHeading(definition.en), definition);
  SECTION_LOOKUP.set(normalizeHeading(definition.zh), definition);
}

function normalizeHeading(value) {
  return String(value ?? '')
    .replace(/\*\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function resolveRoot(cwd) {
  return path.resolve(typeof cwd === 'string' && cwd.trim() ? cwd : process.cwd());
}

function activePathFor(root) {
  return path.join(root, ACTIVE_RELATIVE_PATH);
}

function archiveDirFor(root) {
  return path.join(root, ARCHIVE_RELATIVE_DIR);
}

function normalizeRelativePath(value) {
  let normalized = String(value ?? '').replace(/\\/g, '/');
  normalized = normalized.replace(/\/{2,}/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

function pathComparisonKey(value) {
  const normalized = normalizeRelativePath(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isHandoffStatePath(value) {
  const key = pathComparisonKey(value);
  return key === '.agents/handoff.md' || key.startsWith('.agents/handoff-archive/');
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function hasContent(value) {
  if (typeof value === 'string') {
    return value.trim().length > 0;
  }
  if (Array.isArray(value)) {
    return value.some((item) => {
      if (typeof item === 'string') return item.trim().length > 0;
      if (item && typeof item === 'object') {
        return Object.values(item).some(
          (entry) => typeof entry === 'string' && entry.trim().length > 0,
        );
      }
      return item !== null && item !== undefined;
    });
  }
  return false;
}

function detectLanguageFromGoal(goal) {
  return CJK_PATTERN.test(String(goal ?? '')) ? 'zh' : 'en';
}

function defaultNone(language) {
  return language === 'zh' ? '无' : 'None';
}

function singleLine(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateText(value, maxLength) {
  const text = String(value ?? '');
  const characters = Array.from(text);
  if (characters.length <= maxLength) return text;
  return `${characters.slice(0, Math.max(0, maxLength - 3)).join('').trimEnd()}...`;
}

function makeTitle(goal) {
  const text = singleLine(goal);
  return text ? truncateText(text, 80) : 'Handoff';
}

function normalizeTitle(title, goal) {
  if (isNonEmptyString(title)) {
    return truncateText(singleLine(title), 120);
  }
  return makeTitle(goal);
}

function nowIso() {
  return new Date().toISOString();
}

function atomicWriteFile(filePath, content) {
  const directory = path.dirname(filePath);
  mkdirSync(directory, { recursive: true });
  const temporaryPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );

  try {
    writeFileSync(temporaryPath, content, 'utf8');
    renameSync(temporaryPath, filePath);
  } finally {
    try {
      unlinkSync(temporaryPath);
    } catch {
      // The rename already consumed the temporary file in the normal path.
    }
  }
}

function formatArchiveTimestamp(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

function slugify(value) {
  const normalized = String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return normalized || 'handoff';
}

function nextArchivePath(root, title) {
  const archiveDirectory = archiveDirFor(root);
  const timestamp = formatArchiveTimestamp(new Date());
  const slug = slugify(title);

  for (let attempt = 1; attempt <= 1000; attempt += 1) {
    const suffix = attempt === 1 ? '' : `-${attempt}`;
    const candidate = path.join(archiveDirectory, `${timestamp}-${slug}${suffix}.md`);
    if (!existsSync(candidate)) return candidate;
  }

  throw new Error('Unable to allocate a unique handoff archive filename.');
}

function splitMarkdownDocument(markdown) {
  const raw = String(markdown ?? '');
  let text = raw;
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }

  const lines = text.split('\n');
  const openingLine = lines[0]?.replace(/\r$/, '');
  if (openingLine?.trim() !== '---') {
    return {
      frontmatterPresent: false,
      frontmatterLines: [],
      body: text,
    };
  }

  let closingIndex = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].replace(/\r$/, '').trim() === '---') {
      closingIndex = index;
      break;
    }
  }

  if (closingIndex === -1) {
    return {
      frontmatterPresent: false,
      frontmatterLines: [],
      body: text,
    };
  }

  return {
    frontmatterPresent: true,
    frontmatterLines: lines
      .slice(1, closingIndex)
      .map((line) => line.replace(/\r$/, '')),
    body: lines.slice(closingIndex + 1).join('\n'),
  };
}

function splitTopLevelList(value) {
  const items = [];
  let current = '';
  let quote = null;
  let escaped = false;
  let depth = 0;

  for (const character of value) {
    if (quote) {
      current += character;
      if (quote === '"' && escaped) {
        escaped = false;
        continue;
      }
      if (quote === '"' && character === '\\') {
        escaped = true;
        continue;
      }
      if (character === quote) {
        quote = null;
      }
      continue;
    }

    if (character === '"' || character === "'") {
      quote = character;
      current += character;
      continue;
    }
    if (character === '[' || character === '{' || character === '(') {
      depth += 1;
      current += character;
      continue;
    }
    if (character === ']' || character === '}' || character === ')') {
      depth = Math.max(0, depth - 1);
      current += character;
      continue;
    }
    if (character === ',' && depth === 0) {
      items.push(current.trim());
      current = '';
      continue;
    }
    current += character;
  }

  if (current.trim() || value.trim()) {
    items.push(current.trim());
  }
  return items.filter((item) => item.length > 0);
}

function parseInlineArray(value) {
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed;
  } catch {
    // Fall back to the small YAML inline-list subset below.
  }

  if (!value.startsWith('[')) return [parseYamlScalar(value)];
  const closing = value.lastIndexOf(']');
  const inner = value.slice(1, closing === -1 ? value.length : closing);
  if (!inner.trim()) return [];
  return splitTopLevelList(inner).map((item) => parseYamlScalar(item));
}

function parseYamlScalar(value) {
  const text = String(value ?? '').trim();
  if (!text) return '';

  if (text.startsWith('"')) {
    try {
      return JSON.parse(text);
    } catch {
      if (text.endsWith('"')) {
        return text
          .slice(1, -1)
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\')
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\t/g, '\t');
      }
      return text;
    }
  }

  if (text.startsWith("'")) {
    if (text.endsWith("'") && text.length >= 2) {
      return text.slice(1, -1).replace(/''/g, "'");
    }
    return text;
  }

  if (text.startsWith('[')) {
    return parseInlineArray(text);
  }

  if (text.startsWith('{')) {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  if (/^(true|false)$/i.test(text)) {
    return text.toLowerCase() === 'true';
  }
  if (/^(null|~)$/i.test(text)) {
    return null;
  }
  if (/^[-+]?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[-+]?\d+)?$/i.test(text)) {
    return Number(text);
  }
  return text;
}

function parseFrontmatterLines(lines) {
  const frontmatter = {};

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim() || /^\s*#/.test(line)) continue;

    const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;

    const [, key, rawValue] = match;
    const raw = rawValue ?? '';

    if (/^[|>][-+]?$/.test(raw.trim())) {
      const folded = raw.trim().startsWith('>');
      const collected = [];
      let lookahead = index + 1;
      while (lookahead < lines.length) {
        const candidate = lines[lookahead];
        if (candidate.trim() && !/^\s+/.test(candidate)) break;
        collected.push(candidate.replace(/^\s{0,2}/, ''));
        lookahead += 1;
      }
      frontmatter[key] = folded ? collected.join(' ').trim() : collected.join('\n').trim();
      index = lookahead - 1;
      continue;
    }

    if (!raw.trim()) {
      const items = [];
      let lookahead = index + 1;
      let sawItem = false;

      while (lookahead < lines.length) {
        const candidate = lines[lookahead];
        if (!candidate.trim()) {
          if (sawItem) {
            lookahead += 1;
            continue;
          }
          break;
        }
        const itemMatch = /^\s*-\s+(.*)$/.exec(candidate);
        if (!itemMatch) break;
        sawItem = true;
        items.push(parseYamlScalar(itemMatch[1]));
        lookahead += 1;
      }

      if (sawItem) {
        frontmatter[key] = items;
        index = lookahead - 1;
      } else {
        frontmatter[key] = '';
      }
      continue;
    }

    frontmatter[key] = parseYamlScalar(raw);
  }

  return normalizeFrontmatter(frontmatter);
}

function normalizeFrontmatter(frontmatter) {
  const normalized = { ...frontmatter };

  for (const key of [
    'status',
    'title',
    'language',
    'created_at',
    'updated_at',
    'branch',
    'head',
  ]) {
    if (Object.hasOwn(normalized, key) && normalized[key] !== null && normalized[key] !== undefined) {
      normalized[key] = String(normalized[key]);
    }
  }

  if (Object.hasOwn(normalized, 'schema_version')) {
    const number = Number(normalized.schema_version);
    if (Number.isFinite(number)) normalized.schema_version = number;
  }

  if (Object.hasOwn(normalized, 'git_available')) {
    const value = normalized.git_available;
    normalized.git_available = value === true || String(value).toLowerCase() === 'true';
  }

  if (Object.hasOwn(normalized, 'dirty_count')) {
    const number = Number(normalized.dirty_count);
    if (Number.isFinite(number)) normalized.dirty_count = Math.trunc(number);
  }

  if (Object.hasOwn(normalized, 'dirty_files')) {
    const value = normalized.dirty_files;
    if (Array.isArray(value)) {
      normalized.dirty_files = value.map((item) => String(item));
    } else if (typeof value === 'string' && value.trim()) {
      const trimmed = value.trim();
      try {
        const parsed = JSON.parse(trimmed);
        normalized.dirty_files = Array.isArray(parsed)
          ? parsed.map((item) => String(item))
          : [trimmed];
      } catch {
        normalized.dirty_files =
          trimmed.startsWith('[')
            ? parseInlineArray(trimmed).map((item) => String(item))
            : [trimmed];
      }
    } else {
      normalized.dirty_files = [];
    }
  }

  return normalized;
}

function findSectionHeading(line) {
  const match = /^(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
  if (!match) return null;

  const text = match[2].trim();
  const definition = SECTION_LOOKUP.get(normalizeHeading(text));
  return {
    level: match[1].length,
    definition: definition ?? null,
  };
}

function parseSections(body) {
  const lines = String(body ?? '').split(/\r?\n/);
  const headings = [];
  let activeFence = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const markerChar = fenceMatch[1][0];
      const markerLength = fenceMatch[1].length;
      if (!activeFence) {
        activeFence = { char: markerChar, length: markerLength };
      } else if (
        activeFence.char === markerChar &&
        markerLength >= activeFence.length &&
        /^[ \t]{0,3}(?:`{3,}|~{3,})[ \t]*$/.test(line)
      ) {
        activeFence = null;
      }
      continue;
    }
    if (activeFence) continue;

    const heading = findSectionHeading(line);
    if (heading) {
      headings.push({ ...heading, index });
    }
  }

  const sections = {};
  for (const definition of SECTION_DEFINITIONS) {
    const headingIndex = headings.findIndex(
      (heading) => heading.definition?.key === definition.key,
    );
    if (headingIndex === -1) continue;

    const heading = headings[headingIndex];
    let endIndex = lines.length;
    for (let index = headingIndex + 1; index < headings.length; index += 1) {
      if (headings[index].level <= heading.level) {
        endIndex = headings[index].index;
        break;
      }
    }

    sections[definition.key] = lines.slice(heading.index + 1, endIndex).join('\n').trim();
  }

  const missingSections = SECTION_DEFINITIONS.filter(
    (definition) => !Object.hasOwn(sections, definition.key),
  ).map((definition) => definition.en);

  return { sections, missingSections };
}

export function parseHandoffMarkdown(markdown) {
  const raw = String(markdown ?? '');
  const document = splitMarkdownDocument(raw);
  const frontmatter = document.frontmatterPresent
    ? parseFrontmatterLines(document.frontmatterLines)
    : null;
  const { sections, missingSections } = parseSections(document.body);

  return {
    frontmatter,
    sections,
    raw,
    valid: frontmatter !== null && missingSections.length === 0,
    missingSections,
  };
}

function yamlString(value) {
  const text = String(value ?? '');
  if (!text) return '""';
  if (/[\u0000-\u001f\u007f]/.test(text)) return JSON.stringify(text);

  const isPlainSafe =
    !text.startsWith(' ') &&
    !text.endsWith(' ') &&
    /^[\p{L}\p{N}_./() -]+$/u.test(text) &&
    !/[:#\[\]{}&*!|>'"%@`]/.test(text) &&
    !/^(true|false|null|~|yes|no|on|off)$/i.test(text) &&
    !/^[-+]?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[-+]?\d+)?$/i.test(text) &&
    !text.startsWith('- ') &&
    !text.startsWith('? ') &&
    !text.startsWith(': ');

  return isPlainSafe ? text : JSON.stringify(text);
}

function yamlValue(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (value === null || value === undefined) return '""';
  return yamlString(value);
}

function serializeFrontmatter(frontmatter) {
  const language = frontmatter.language === 'zh' ? 'zh' : 'en';
  const dirtyFiles = Array.isArray(frontmatter.dirty_files)
    ? frontmatter.dirty_files.map((item) => String(item))
    : [];
  const title = normalizeTitle(frontmatter.title, frontmatter.goal);
  const schemaVersion = Number(frontmatter.schema_version ?? SCHEMA_VERSION);
  const status = VALID_STATUSES.includes(frontmatter.status) ? frontmatter.status : 'active';
  const createdAt = String(frontmatter.created_at ?? nowIso());
  const updatedAt = String(frontmatter.updated_at ?? createdAt);

  return [
    '---',
    `schema_version: ${Number.isFinite(schemaVersion) ? schemaVersion : SCHEMA_VERSION}`,
    `status: ${status}`,
    `title: ${yamlString(title)}`,
    `language: ${language}`,
    `created_at: ${yamlString(createdAt)}`,
    `updated_at: ${yamlString(updatedAt)}`,
    `git_available: ${frontmatter.git_available === true ? 'true' : 'false'}`,
    `branch: ${yamlString(frontmatter.branch ?? '')}`,
    `head: ${yamlString(frontmatter.head ?? '')}`,
    `dirty_count: ${dirtyFiles.length}`,
    `dirty_files: ${JSON.stringify(dirtyFiles)}`,
    '---',
  ].join('\n');
}

function sectionValue(sections, definition) {
  if (!sections || typeof sections !== 'object') return '';
  return (
    sections[definition.key] ??
    sections[definition.en] ??
    sections[definition.zh] ??
    ''
  );
}

function formatListEntry(item, language) {
  if (typeof item === 'string' || typeof item === 'number') {
    return `- ${String(item).trim()}`;
  }
  if (!item || typeof item !== 'object') {
    return `- ${String(item).trim()}`;
  }

  const primary =
    item.decision ??
    item.text ??
    item.summary ??
    item.title ??
    item.description ??
    item.note ??
    JSON.stringify(item);
  const reason = item.reason ?? item.why ?? item.rationale;
  const rejected =
    item.rejected === true ||
    /^(rejected|declined|abandoned|否决|已否决)$/i.test(String(item.status ?? ''));
  const label = rejected
    ? language === 'zh'
      ? `已否决：${primary}`
      : `Rejected: ${primary}`
    : String(primary);
  return `- ${String(label).trim()}${reason ? ` — ${String(reason).trim()}` : ''}`;
}

function formatSectionContent(value, language) {
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== null && item !== undefined && String(item).trim() !== '')
      .map((item) => formatListEntry(item, language))
      .join('\n');
  }
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

function formatDecisionsSection(payload, language) {
  const rawDecisions = payload?.decisionsAndRejected ?? payload?.decisions;
  const hasConfirmed = hasContent(payload?.confirmedDecisions);
  const hasRejected = hasContent(payload?.rejectedApproaches);

  if (!hasConfirmed && !hasRejected) {
    return formatSectionContent(rawDecisions, language);
  }

  const blocks = [];
  if (hasContent(rawDecisions)) {
    blocks.push(formatSectionContent(rawDecisions, language));
  }
  if (hasConfirmed) {
    const label = language === 'zh' ? '### 已确认决策' : '### Confirmed Decisions';
    blocks.push(`${label}\n${formatSectionContent(payload.confirmedDecisions, language)}`);
  }
  if (hasRejected) {
    const label = language === 'zh' ? '### 已否决方案（勿重复尝试）' : '### Rejected Approaches (Do Not Retry)';
    const items = Array.isArray(payload.rejectedApproaches)
      ? payload.rejectedApproaches.map((item) => {
          if (typeof item === 'string') {
            return `- ${item.trim()}`;
          }
          if (item && typeof item === 'object') {
            const approach = item.approach ?? item.option ?? item.summary ?? item.title ?? item.text ?? JSON.stringify(item);
            const reason = item.reason ?? item.why ?? item.rationale ?? '';
            return `- ${String(approach).trim()}${reason ? ` — ${String(reason).trim()}` : ''}`;
          }
          return `- ${String(item).trim()}`;
        }).join('\n')
      : formatSectionContent(payload.rejectedApproaches, language);
    blocks.push(`${label}\n${items}`);
  }
  return blocks.filter(Boolean).join('\n\n');
}

function renderModifiedFiles(reportedFiles, language) {
  if (!Array.isArray(reportedFiles) || reportedFiles.length === 0) {
    return defaultNone(language);
  }

  const lines = [];
  for (const item of reportedFiles) {
    if (typeof item === 'string') {
      const normalized = normalizeRelativePath(item);
      if (normalized) lines.push(`- \`${normalized}\``);
      continue;
    }
    if (!item || typeof item !== 'object') continue;

    const normalized = normalizeRelativePath(item.path ?? item.file ?? '');
    if (!normalized) continue;
    const badge = item.badge ? ` ${item.badge}` : '';
    const note = item.note ? ` — ${String(item.note).trim()}` : '';
    lines.push(`- \`${normalized}\`${badge}${note}`);
  }

  return lines.length > 0 ? lines.join('\n') : defaultNone(language);
}

function renderDocument(frontmatter, sections) {
  const language = frontmatter.language === 'zh' ? 'zh' : 'en';
  const blocks = [serializeFrontmatter(frontmatter), ''];

  for (const definition of SECTION_DEFINITIONS) {
    const label = language === 'zh' ? definition.zh : definition.en;
    const content = formatSectionContent(sectionValue(sections, definition), language);
    blocks.push(`## ${label}`, '');
    if (content) blocks.push(content);
    blocks.push('');
  }

  return `${blocks.join('\n').replace(/\n+$/g, '')}\n`;
}

export function renderHandoffMarkdown(frontmatterOrPayload = {}, sectionsInput) {
  let frontmatter;
  let sections;

  if (sectionsInput !== undefined) {
    frontmatter = { ...(frontmatterOrPayload ?? {}) };
    sections = sectionsInput ?? {};
  } else if (
    frontmatterOrPayload &&
    typeof frontmatterOrPayload === 'object' &&
    Object.hasOwn(frontmatterOrPayload, 'frontmatter') &&
    Object.hasOwn(frontmatterOrPayload, 'sections')
  ) {
    frontmatter = { ...(frontmatterOrPayload.frontmatter ?? {}) };
    sections = frontmatterOrPayload.sections ?? {};
  } else {
    const payload = frontmatterOrPayload && typeof frontmatterOrPayload === 'object'
      ? frontmatterOrPayload
      : {};
    const language =
      payload.language === 'zh' || payload.language === 'en'
        ? payload.language
        : detectLanguageFromGoal(payload.goal);
    const createdAt = String(payload.created_at ?? nowIso());
    frontmatter = {
      schema_version: SCHEMA_VERSION,
      status: 'active',
      title: normalizeTitle(payload.title, payload.goal),
      language,
      created_at: createdAt,
      updated_at: String(payload.updated_at ?? createdAt),
      git_available: false,
      branch: '',
      head: '',
      dirty_files: [],
    };
    sections = {
      currentGoal: payload.goal ?? '',
      decisions: formatDecisionsSection(payload, language),
      modifiedFiles: renderModifiedFiles(payload.modifiedFiles, language),
      blockers: hasContent(payload.blockers) ? payload.blockers : defaultNone(language),
      nextAction: payload.nextAction ?? '',
    };
  }

  return renderDocument(frontmatter, sections);
}

function validateModifiedFiles(value, errors) {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    errors.push('modifiedFiles must be an array when provided.');
    return;
  }

  for (const [index, item] of value.entries()) {
    if (typeof item === 'string') {
      if (!item.trim()) errors.push(`modifiedFiles[${index}] must be a non-empty path.`);
      continue;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`modifiedFiles[${index}] must be a path string or an object with a path.`);
      continue;
    }
    if (!isNonEmptyString(item.path)) {
      errors.push(`modifiedFiles[${index}].path must be a non-empty string.`);
    }
    if (item.note !== undefined && typeof item.note !== 'string') {
      errors.push(`modifiedFiles[${index}].note must be a string.`);
    }
  }
}

export function validatePayload(payload) {
  const errors = [];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {
      ok: false,
      errors: ['payload must be an object.'],
      language: 'en',
    };
  }

  if (!isNonEmptyString(payload.goal)) {
    errors.push('goal is required and must be a non-empty string.');
  }
  if (payload.title !== undefined && typeof payload.title !== 'string') {
    errors.push('title must be a string when provided.');
  }

  const decisions = payload.decisionsAndRejected ?? payload.decisions;
  const hasStructuredDecisions =
    hasContent(payload.confirmedDecisions) || hasContent(payload.rejectedApproaches);
  if (!hasContent(decisions) && !hasStructuredDecisions) {
    errors.push(
      'decisions (or decisionsAndRejected, or confirmedDecisions/rejectedApproaches) is required and must have content.',
    );
  }

  if (!isNonEmptyString(payload.nextAction)) {
    errors.push('nextAction is required and must be a non-empty string.');
  }

  validateModifiedFiles(payload.modifiedFiles, errors);

  if (payload.blockers !== undefined) {
    if (
      typeof payload.blockers !== 'string' &&
      !Array.isArray(payload.blockers)
    ) {
      errors.push('blockers must be a string or an array when provided.');
    }
  }

  if (payload.language !== undefined && payload.language !== 'en' && payload.language !== 'zh') {
    errors.push('language must be either "en" or "zh" when provided.');
  }

  const language =
    payload.language === 'en' || payload.language === 'zh'
      ? payload.language
      : detectLanguageFromGoal(payload.goal);

  return {
    ok: errors.length === 0,
    errors,
    language,
  };
}

function fallbackGitSnapshot() {
  return {
    available: false,
    isRepo: false,
    branch: '',
    head: '',
    dirtyFiles: [],
    handoffIgnored: null,
  };
}

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function shortGitStatus(xy) {
  if (xy === '??') return '??';
  if (xy === '!!') return '!!';
  const [indexStatus, worktreeStatus] = xy;
  if (indexStatus && indexStatus !== ' ' && indexStatus !== '?') return indexStatus;
  if (worktreeStatus && worktreeStatus !== ' ') return worktreeStatus;
  return xy.trim() || '?';
}

function parseGitStatus(stdout) {
  const tokens = String(stdout ?? '').split('\0');
  const dirtyFiles = [];
  const dirtyStatuses = {};
  const seen = new Set();

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token) continue;

    const xy = token.slice(0, 2);
    const rawPath = token.length >= 4 ? token.slice(3) : '';
    const renamedOrCopied = xy.includes('R') || xy.includes('C');
    if (renamedOrCopied) {
      index += 1;
    }
    if (!rawPath) continue;

    const normalized = normalizeRelativePath(rawPath);
    if (!normalized || isHandoffStatePath(normalized)) continue;
    if (xy === '!!') continue;

    const status = shortGitStatus(xy);
    const key = pathComparisonKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    dirtyFiles.push(normalized);
    dirtyStatuses[normalized] = status;
  }

  return { dirtyFiles, dirtyStatuses };
}

function handoffIgnored(cwd) {
  try {
    runGit(cwd, ['check-ignore', '-q', ACTIVE_RELATIVE_PATH]);
    return true;
  } catch (error) {
    if (Number(error?.status) === 1) return false;
    return null;
  }
}

export function collectGitSnapshot(cwd = process.cwd()) {
  const root = resolveRoot(cwd);

  try {
    const insideWorkTree = runGit(root, ['rev-parse', '--is-inside-work-tree']).trim();
    if (insideWorkTree !== 'true') return fallbackGitSnapshot();
  } catch {
    return fallbackGitSnapshot();
  }

  try {
    let branch = '';
    try {
      branch = runGit(root, ['symbolic-ref', '--short', 'HEAD']).trim();
    } catch {
      // Detached HEAD.
    }
    if (!branch) {
      try {
        branch = runGit(root, ['branch', '--show-current']).trim();
      } catch {
        // Continue with an explicit detached marker below.
      }
    }
    if (!branch) branch = '(detached)';

    let head = '';
    try {
      head = runGit(root, ['rev-parse', '--short', 'HEAD']).trim();
    } catch {
      // A repository with no commits has no HEAD revision yet.
    }

    const statusOutput = runGit(root, ['status', '--porcelain=v1', '-uall', '-z']);
    const { dirtyFiles, dirtyStatuses } = parseGitStatus(statusOutput);

    return {
      available: true,
      isRepo: true,
      branch,
      head,
      dirtyFiles,
      handoffIgnored: handoffIgnored(root),
      dirtyStatuses,
    };
  } catch {
    return fallbackGitSnapshot();
  }
}

function normalizeReportedFiles(reportedFiles) {
  if (!Array.isArray(reportedFiles)) return [];
  const normalized = [];
  const seen = new Set();

  for (const item of reportedFiles) {
    let reportedPath = '';
    let note = '';

    if (typeof item === 'string') {
      reportedPath = item;
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      reportedPath = item.path ?? item.file ?? '';
      note = item.note === undefined ? '' : String(item.note);
    }

    const normalizedPath = normalizeRelativePath(reportedPath);
    if (!normalizedPath) continue;
    const key = pathComparisonKey(normalizedPath);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push({ path: normalizedPath, note: note.trim() });
  }

  return normalized;
}

function gitStatusFor(gitSnapshot, normalizedPath) {
  const statuses =
    gitSnapshot?.dirtyStatuses ??
    gitSnapshot?.statuses ??
    null;
  if (statuses && typeof statuses === 'object') {
    if (Object.hasOwn(statuses, normalizedPath)) return String(statuses[normalizedPath]);
    const key = pathComparisonKey(normalizedPath);
    for (const [candidate, status] of Object.entries(statuses)) {
      if (pathComparisonKey(candidate) === key) return String(status);
    }
  }

  if (Array.isArray(gitSnapshot?.dirtyFiles)) {
    for (const candidate of gitSnapshot.dirtyFiles) {
      if (candidate && typeof candidate === 'object') {
        const candidatePath = candidate.path ?? candidate.file ?? '';
        if (pathComparisonKey(candidatePath) === pathComparisonKey(normalizedPath)) {
          return String(candidate.status ?? '?');
        }
      }
    }
  }

  return '?';
}

export function reconcileModifiedFiles(reportedFiles, gitSnapshot = {}) {
  const available = gitSnapshot?.available === true;
  const dirtyFiles = Array.isArray(gitSnapshot?.dirtyFiles)
    ? gitSnapshot.dirtyFiles
        .map((item) =>
          item && typeof item === 'object'
            ? item.path ?? item.file ?? ''
            : item,
        )
        .map((item) => normalizeRelativePath(item))
        .filter(Boolean)
    : [];
  const dirtyKeys = new Map();
  for (const dirtyPath of dirtyFiles) {
    dirtyKeys.set(pathComparisonKey(dirtyPath), dirtyPath);
  }

  const reported = normalizeReportedFiles(reportedFiles);
  const entries = [];
  const addedFromGit = [];
  const cleanOrCommitted = [];
  const matched = [];
  const seen = new Set();

  for (const report of reported) {
    const key = pathComparisonKey(report.path);
    seen.add(key);
    const gitPath = dirtyKeys.get(key);

    if (gitPath && available) {
      const status = gitStatusFor(gitSnapshot, report.path);
      matched.push(report.path);
      entries.push({
        path: report.path,
        note: report.note,
        gitStatus: status,
        badge: `[git: ${status}]`,
        source: 'matched',
      });
    } else if (available) {
      cleanOrCommitted.push(report.path);
      entries.push({
        path: report.path,
        note: report.note,
        gitStatus: null,
        badge: '[clean/committed]',
        source: 'reported',
      });
    } else {
      entries.push({
        path: report.path,
        note: report.note,
        gitStatus: null,
        badge: '[unverified]',
        source: 'reported',
      });
    }
  }

  if (available) {
    for (const dirtyPath of dirtyFiles) {
      const key = pathComparisonKey(dirtyPath);
      if (seen.has(key)) continue;
      seen.add(key);
      const status = gitStatusFor(gitSnapshot, dirtyPath);
      addedFromGit.push(dirtyPath);
      entries.push({
        path: dirtyPath,
        note: '',
        gitStatus: status,
        badge: `[git-unmentioned: ${status}]`,
        source: 'git-unmentioned',
      });
    }
  }

  return {
    entries,
    addedFromGit,
    cleanOrCommitted,
    matched,
  };
}

function normalizeDirtyList(value) {
  let list = value;
  if (typeof list === 'string') {
    const trimmed = list.trim();
    try {
      const parsed = JSON.parse(trimmed);
      list = Array.isArray(parsed) ? parsed : [];
    } catch {
      list = trimmed.startsWith('[') ? parseInlineArray(trimmed) : [];
    }
  }
  if (!Array.isArray(list)) return [];

  const normalized = [];
  const seen = new Set();
  for (const item of list) {
    const candidate =
      item && typeof item === 'object' ? item.path ?? item.file ?? '' : item;
    const dirtyPath = normalizeRelativePath(candidate);
    if (!dirtyPath) continue;
    const key = pathComparisonKey(dirtyPath);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(dirtyPath);
  }
  return normalized;
}

function countCommitsBetween(cwd, savedHead, currentHead) {
  if (!/^[0-9a-f]{4,40}$/i.test(savedHead) || !/^[0-9a-f]{4,40}$/i.test(currentHead)) {
    return null;
  }

  try {
    const output = runGit(cwd, ['rev-list', '--count', `${savedHead}..HEAD`]).trim();
    const count = Number.parseInt(output, 10);
    return Number.isFinite(count) && count >= 0 ? count : null;
  } catch {
    return null;
  }
}

export function detectDrift(snapshotMeta, liveGit, cwd = process.cwd()) {
  const result = {
    hasDrift: false,
    branchChanged: false,
    headChanged: false,
    commitsSince: null,
    newDirtyFiles: [],
    resolvedDirtyFiles: [],
    summary: [],
  };

  if (!snapshotMeta) return result;

  const saved = snapshotMeta.frontmatter ?? snapshotMeta;
  if (!saved || typeof saved !== 'object') return result;

  const root = resolveRoot(cwd);
  const live = liveGit && typeof liveGit === 'object' ? liveGit : fallbackGitSnapshot();
  if (live.available !== true) {
    result.summary.push('Git is unavailable; branch, HEAD, and dirty files could not be verified.');
    return result;
  }

  const savedBranch = String(saved.branch ?? '');
  const savedHead = String(saved.head ?? '');
  const liveBranch = String(live.branch ?? '');
  const liveHead = String(live.head ?? '');
  const savedDirty = normalizeDirtyList(saved.dirty_files ?? saved.dirtyFiles);
  const liveDirty = normalizeDirtyList(live.dirtyFiles);

  result.branchChanged = savedBranch !== liveBranch;
  result.headChanged = savedHead !== liveHead;
  result.commitsSince =
    result.headChanged && savedHead && liveHead
      ? countCommitsBetween(root, savedHead, liveHead)
      : null;

  const savedDirtyKeys = new Map(
    savedDirty.map((dirtyPath) => [pathComparisonKey(dirtyPath), dirtyPath]),
  );
  const liveDirtyKeys = new Map(
    liveDirty.map((dirtyPath) => [pathComparisonKey(dirtyPath), dirtyPath]),
  );

  result.newDirtyFiles = liveDirty.filter(
    (dirtyPath) => !savedDirtyKeys.has(pathComparisonKey(dirtyPath)),
  );
  result.resolvedDirtyFiles = savedDirty.filter(
    (dirtyPath) => !liveDirtyKeys.has(pathComparisonKey(dirtyPath)),
  );

  if (result.branchChanged) {
    result.summary.push(
      `Branch changed from ${savedBranch || '(unknown)'} to ${liveBranch || '(unknown)'}.`,
    );
  }
  if (result.headChanged) {
    const commits =
      result.commitsSince !== null && result.commitsSince > 0
        ? ` (${result.commitsSince} new commit${result.commitsSince === 1 ? '' : 's'})`
        : '';
    result.summary.push(
      `HEAD moved from ${savedHead || '(none)'} to ${liveHead || '(none)'}${commits}.`,
    );
  }
  if (result.newDirtyFiles.length > 0) {
    result.summary.push(`New dirty file(s): ${result.newDirtyFiles.join(', ')}.`);
  }
  if (result.resolvedDirtyFiles.length > 0) {
    result.summary.push(
      `No longer dirty: ${result.resolvedDirtyFiles.join(', ')}.`,
    );
  }

  result.hasDrift =
    result.branchChanged ||
    result.headChanged ||
    result.newDirtyFiles.length > 0 ||
    result.resolvedDirtyFiles.length > 0;

  return result;
}

export function readHandoff(cwd = process.cwd()) {
  const root = resolveRoot(cwd);
  const handoffPath = activePathFor(root);

  if (!existsSync(handoffPath)) {
    return {
      exists: false,
      path: handoffPath,
      frontmatter: null,
      sections: {},
      raw: '',
      valid: false,
      missingSections: SECTION_DEFINITIONS.map((definition) => definition.en),
    };
  }

  const raw = readFileSync(handoffPath, 'utf8');
  const parsed = parseHandoffMarkdown(raw);

  return {
    exists: true,
    path: handoffPath,
    ...parsed,
  };
}

function listRecentArchives(cwd) {
  const archiveDirectory = archiveDirFor(resolveRoot(cwd));

  try {
    return readdirSync(archiveDirectory, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => {
        const filePath = path.join(archiveDirectory, entry.name);
        let modified = 0;
        try {
          modified = statSync(filePath).mtimeMs;
        } catch {
          modified = 0;
        }
        return { name: entry.name, modified };
      })
      .sort((left, right) => {
        if (right.modified !== left.modified) return right.modified - left.modified;
        return right.name.localeCompare(left.name);
      })
      .slice(0, 5)
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

export function checkHandoff(cwd = process.cwd()) {
  const root = resolveRoot(cwd);
  const handoff = readHandoff(root);
  const git = collectGitSnapshot(root);
  const drift = handoff.exists
    ? detectDrift(handoff.frontmatter, git, root)
    : {
        hasDrift: false,
        branchChanged: false,
        headChanged: false,
        commitsSince: null,
        newDirtyFiles: [],
        resolvedDirtyFiles: [],
        summary: [],
      };

  return {
    ...handoff,
    git,
    drift,
    recentArchives: listRecentArchives(root),
  };
}

function parseHandoffTitle(raw) {
  const parsed = parseHandoffMarkdown(raw);
  return (
    parsed.frontmatter?.title ||
    singleLine(parsed.sections.currentGoal ?? '') ||
    'handoff'
  );
}

function archiveExistingHandoff(root) {
  const handoffPath = activePathFor(root);
  if (!existsSync(handoffPath)) return null;

  const raw = readFileSync(handoffPath, 'utf8');
  const archivePath = nextArchivePath(root, parseHandoffTitle(raw));
  mkdirSync(path.dirname(archivePath), { recursive: true });
  renameSync(handoffPath, archivePath);
  return archivePath;
}

function serializeUpdatedValue(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return yamlString(value);
}

function locateFrontmatter(raw) {
  const text = String(raw ?? '');
  const bomOffset = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const firstNewline = text.indexOf('\n', bomOffset);
  const firstLine = text
    .slice(bomOffset, firstNewline === -1 ? text.length : firstNewline)
    .replace(/\r$/, '');
  if (firstLine.trim() !== '---') return null;

  const contentStart = firstNewline === -1 ? text.length : firstNewline + 1;
  let lineStart = contentStart;
  while (lineStart <= text.length) {
    const newline = text.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(lineStart, lineEnd).replace(/\r$/, '');
    if (line.trim() === '---') {
      return {
        frontmatterStart: contentStart,
        closingStart: lineStart,
        openingEnd: contentStart,
      };
    }
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  return null;
}

function updateFrontmatterFields(raw, updates) {
  const location = locateFrontmatter(raw);
  if (!location) {
    throw new Error('Cannot update handoff metadata: YAML frontmatter is missing.');
  }

  const opening = raw.slice(0, location.openingEnd);
  const newline = opening.endsWith('\r\n') ? '\r\n' : '\n';
  const frontmatterContent = raw.slice(location.frontmatterStart, location.closingStart);
  const lines = frontmatterContent.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  for (const [key, value] of Object.entries(updates)) {
    const lineIndex = lines.findIndex((line) =>
      new RegExp(`^${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:`).test(line),
    );
    const nextLine = `${key}: ${serializeUpdatedValue(value)}`;
    if (lineIndex === -1) {
      lines.push(nextLine);
    } else {
      lines[lineIndex] = nextLine;
    }
  }

  const rebuiltFrontmatter = `${lines.join(newline)}${newline}`;
  return `${opening}${rebuiltFrontmatter}${raw.slice(location.closingStart)}`;
}

export function markHandoffStatus(cwd = process.cwd(), nextStatus) {
  if (!VALID_STATUSES.includes(nextStatus)) {
    throw new Error(
      `Invalid handoff status "${nextStatus}". Expected one of: ${VALID_STATUSES.join(', ')}.`,
    );
  }

  const root = resolveRoot(cwd);
  const handoffPath = activePathFor(root);
  if (!existsSync(handoffPath)) {
    return {
      ok: false,
      exists: false,
      path: handoffPath,
      error: 'No active handoff note exists.',
    };
  }

  const raw = readFileSync(handoffPath, 'utf8');
  const updatedAt = nowIso();
  const updated = updateFrontmatterFields(raw, {
    status: nextStatus,
    updated_at: updatedAt,
  });
  atomicWriteFile(handoffPath, updated);

  return {
    ok: true,
    exists: true,
    path: handoffPath,
    status: nextStatus,
    updatedAt,
  };
}

export function archiveHandoff(cwd = process.cwd(), options = {}) {
  const root = resolveRoot(cwd);
  const handoffPath = activePathFor(root);
  if (!existsSync(handoffPath)) {
    return { ok: true, archived: false };
  }

  const reason = String(options?.reason ?? '').toLowerCase();
  const raw = readFileSync(handoffPath, 'utf8');
  const updates = { updated_at: nowIso() };
  if (reason === 'completed' || reason === 'dismissed') {
    updates.status = 'completed';
  }

  let content = raw;
  try {
    content = updateFrontmatterFields(raw, updates);
  } catch {
    // Preserve malformed/unframed notes verbatim rather than losing them.
  }

  if (content !== raw) {
    atomicWriteFile(handoffPath, content);
  }

  const archivePath = nextArchivePath(root, parseHandoffTitle(content));
  mkdirSync(path.dirname(archivePath), { recursive: true });
  renameSync(handoffPath, archivePath);

  return {
    ok: true,
    archived: true,
    archivedTo: archivePath,
  };
}

export function writeHandoff(cwd = process.cwd(), payload = {}) {
  const root = resolveRoot(cwd);
  const validation = validatePayload(payload);
  if (!validation.ok) {
    const error = new Error(`Invalid handoff payload: ${validation.errors.join(' ')}`);
    error.code = 'ERR_INVALID_HANDOFF_PAYLOAD';
    error.errors = validation.errors;
    throw error;
  }

  const language = validation.language;
  const git = collectGitSnapshot(root);
  const reconciliation = reconcileModifiedFiles(payload.modifiedFiles ?? [], git);
  const createdAt = nowIso();
  const title = normalizeTitle(payload.title, payload.goal);
  const blockers = hasContent(payload.blockers)
    ? formatSectionContent(payload.blockers, language)
    : defaultNone(language);

  const handoffPath = activePathFor(root);
  let archivedTo = null;
  if (existsSync(handoffPath)) {
    archivedTo = archiveExistingHandoff(root);
  }

  const frontmatter = {
    schema_version: SCHEMA_VERSION,
    status: 'active',
    title,
    language,
    created_at: createdAt,
    updated_at: createdAt,
    git_available: git.available === true,
    branch: git.branch ?? '',
    head: git.head ?? '',
    dirty_files: git.dirtyFiles ?? [],
  };
  const sections = {
    currentGoal: String(payload.goal).trim(),
    decisions: formatDecisionsSection(payload, language),
    modifiedFiles: renderModifiedFiles(reconciliation.entries, language),
    blockers,
    nextAction: String(payload.nextAction).trim(),
  };
  const markdown = renderDocument(frontmatter, sections);
  atomicWriteFile(handoffPath, markdown);

  const gitignoreWarning =
    git.available && git.handoffIgnored === false
      ? '.agents/handoff.md is not ignored by git. Add .agents/handoff.md and .agents/handoff-archive/ to .gitignore to keep local handoff state out of commits.'
      : null;

  return {
    ok: true,
    path: handoffPath,
    archivedTo,
    status: 'active',
    title,
    language,
    git,
    reconciliation,
    gitignoreWarning,
  };
}

function safeParseJsonObject(text) {
  if (text && typeof text === 'object' && !Array.isArray(text)) return text;
  if (typeof text !== 'string' || !text.trim()) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function firstWorkspacePath(payload) {
  if (Array.isArray(payload?.workspacePaths)) {
    const found = payload.workspacePaths.find(
      (candidate) => typeof candidate === 'string' && candidate.trim(),
    );
    if (found) return found;
  }
  return null;
}

function detectClient(client, payload) {
  if (client === 'antigravity' || client === 'claude') return client;

  const isClaudePayload =
    Object.hasOwn(payload, 'hook_event_name') ||
    Object.hasOwn(payload, 'session_id') ||
    Object.hasOwn(payload, 'transcript_path');
  if (isClaudePayload) return 'claude';

  const isAntigravityPayload =
    Object.hasOwn(payload, 'hookEventName') ||
    Object.hasOwn(payload, 'workspacePaths') ||
    Object.hasOwn(payload, 'conversationId');
  if (isAntigravityPayload) return 'antigravity';

  if (process.env.CLAUDE_PROJECT_DIR) return 'claude';
  return 'antigravity';
}

function startupMessage(handoff) {
  const frontmatter = handoff.frontmatter ?? {};
  const title = singleLine(frontmatter.title || 'Untitled handoff');
  const goal = singleLine(handoff.sections?.currentGoal ?? '');
  const nextAction = singleLine(handoff.sections?.nextAction ?? '');
  const updatedAt = frontmatter.updated_at || 'an unknown time';
  const status = frontmatter.status;

  const lines = [
    `A ${status} handoff note is available (updated ${updatedAt}).`,
    `Title: ${title}.`,
  ];

  if (goal && goal !== title) {
    lines.push(`Current goal: ${truncateText(goal, 300)}.`);
  }
  if (handoff.drift?.hasDrift && handoff.drift.summary.length > 0) {
    lines.push(`Git drift warning: ${handoff.drift.summary.join(' ')}`);
  }
  if (nextAction) {
    lines.push(`Next first action: ${truncateText(nextAction, 300)}.`);
  }

  lines.push(
    'Briefly surface this context to the user and offer `/resume-handoff` to continue with a git drift check. If the work is already finished, offer to archive the handoff note.',
  );

  return lines.join('\n');
}

export function handleSessionStart({
  client,
  stdinText,
  cwd,
} = {}) {
  try {
    const stdinPayload = safeParseJsonObject(stdinText);
    const explicitCwd =
      typeof cwd === 'string' && cwd.trim() ? cwd : null;
    const workspacePath = firstWorkspacePath(stdinPayload);
    const payloadCwd =
      typeof stdinPayload.cwd === 'string' && stdinPayload.cwd.trim()
        ? stdinPayload.cwd
        : null;
    const resolvedCwd =
      explicitCwd ||
      payloadCwd ||
      workspacePath ||
      process.env.CLAUDE_PROJECT_DIR ||
      process.cwd();

    const resolvedClient = detectClient(client, stdinPayload);
    const handoff = checkHandoff(resolvedCwd);
    const status = handoff.frontmatter?.status;
    if (!handoff.exists || (status !== 'active' && status !== 'resumed')) {
      return {};
    }

    const message = startupMessage(handoff);

    if (resolvedClient === 'claude') {
      return {
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: message,
        },
      };
    }

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: message,
          },
        },
      ],
    };
  } catch {
    return {};
  }
}

function readStdinText() {
  if (process.stdin.isTTY) return '';
  try {
    return readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function parseCliArguments(argv) {
  const options = {};
  const flags = new Set();
  const positionals = [];
  const valueOptions = new Set([
    'cwd',
    'client',
    'reason',
    'status',
    'payload',
    'payload-file',
    'input',
    'goal',
    'title',
    'decisions',
    'next-action',
    'blockers',
    'language',
    'files',
  ]);

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--') {
      positionals.push(...argv.slice(index + 1));
      break;
    }
    if (argument === '--help' || argument === '-h') {
      flags.add('help');
      continue;
    }
    if (argument === '--version' || argument === '-v') {
      flags.add('version');
      continue;
    }
    if (argument.startsWith('--')) {
      const equalsIndex = argument.indexOf('=');
      const name =
        equalsIndex === -1 ? argument.slice(2) : argument.slice(2, equalsIndex);
      if (valueOptions.has(name)) {
        if (equalsIndex !== -1) {
          options[name] = argument.slice(equalsIndex + 1);
        } else {
          const value = argv[index + 1];
          if (value === undefined) {
            throw new Error(`Option --${name} requires a value.`);
          }
          options[name] = value;
          index += 1;
        }
      } else {
        flags.add(name);
      }
      continue;
    }
    positionals.push(argument);
  }

  return { options, flags, positionals };
}

function parseJsonArgument(value, label) {
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${label} must contain a JSON object.`);
    }
    return parsed;
  } catch (error) {
    throw new Error(`Unable to parse ${label}: ${error.message}`);
  }
}

function payloadFromCli(options, positionals) {
  let payload = {};

  const payloadFile = options['payload-file'] ?? options.input;
  if (options.payload) {
    payload = parseJsonArgument(options.payload, '--payload');
  } else if (payloadFile) {
    payload = parseJsonArgument(
      readFileSync(path.resolve(payloadFile), 'utf8'),
      options.input ? '--input' : '--payload-file',
    );
  } else {
    const stdin = readStdinText();
    if (stdin.trim()) {
      payload = parseJsonArgument(stdin, 'stdin');
    }
  }

  const directFields = {
    goal: options.goal,
    title: options.title,
    decisions: options.decisions,
    nextAction: options['next-action'],
    blockers: options.blockers,
    language: options.language,
  };
  for (const [key, value] of Object.entries(directFields)) {
    if (value !== undefined) payload[key] = value;
  }

  if (options.files !== undefined) {
    const rawFiles = options.files;
    if (rawFiles.trim().startsWith('[')) {
      let parsedFiles;
      try {
        parsedFiles = JSON.parse(rawFiles);
      } catch (error) {
        throw new Error(`Unable to parse --files: ${error.message}`);
      }
      if (!Array.isArray(parsedFiles)) {
        throw new Error('--files must be a JSON array or a comma-separated list of paths.');
      }
      payload.modifiedFiles = parsedFiles;
    } else {
      payload.modifiedFiles = rawFiles
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    }
  }

  if (positionals[1]) {
    throw new Error(`Unexpected argument: ${positionals[1]}`);
  }

  return payload;
}

function cliHelp() {
  return [
    'handoff-helper',
    '',
    'Usage:',
    '  handoff-helper.mjs session-start [--client antigravity|claude] [--cwd PATH]',
    '  handoff-helper.mjs write [--cwd PATH] [--payload JSON | --input FILE | --payload-file FILE]',
    '  handoff-helper.mjs read [--cwd PATH]',
    '  handoff-helper.mjs check [--cwd PATH]',
    '  handoff-helper.mjs mark --status <active|resumed|completed> [--cwd PATH]',
    '  handoff-helper.mjs status <active|resumed|completed> [--cwd PATH]',
    '  handoff-helper.mjs archive [--reason completed|dismissed] [--cwd PATH]',
  ].join('\n');
}

function writeJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function main() {
  const { options, flags, positionals } = parseCliArguments(process.argv.slice(2));
  const command = positionals[0] ?? 'help';

  if (flags.has('help') || command === 'help') {
    process.stdout.write(`${cliHelp()}\n`);
    return;
  }
  if (flags.has('version')) {
    writeJson({ name: 'handoff-note', version: '0.1.0' });
    return;
  }

  if (command === 'session-start') {
    if (positionals[1]) throw new Error(`Unexpected argument: ${positionals[1]}`);
    const result = handleSessionStart({
      client: options.client,
      stdinText: readStdinText(),
      cwd: options.cwd,
    });
    writeJson(result);
    return;
  }

  if (command === 'write') {
    const payload = payloadFromCli(options, positionals);
    writeJson(writeHandoff(options.cwd, payload));
    return;
  }

  if (command === 'read') {
    writeJson(readHandoff(options.cwd));
    return;
  }

  if (command === 'check') {
    writeJson(checkHandoff(options.cwd));
    return;
  }

  if (
    command === 'status' ||
    command === 'mark' ||
    command === 'mark-status' ||
    command === 'set-status'
  ) {
    const status = options.status ?? positionals[1];
    if (!status) {
      throw new Error('A status is required: active, resumed, or completed.');
    }
    if (positionals[1] && options.status) {
      throw new Error('Provide the status either positionally or with --status, not both.');
    }
    writeJson(markHandoffStatus(options.cwd, status));
    return;
  }

  if (command === 'archive' || command === 'archive-handoff') {
    writeJson(archiveHandoff(options.cwd, { reason: options.reason }));
    return;
  }

  throw new Error(`Unknown command: ${command}\n\n${cliHelp()}`);
}

function normalizedRealPath(value) {
  const resolved = realpathSync(path.resolve(value));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isDirectExecution() {
  const entry = process.argv[1];
  if (!entry) return false;

  try {
    return (
      normalizedRealPath(fileURLToPath(import.meta.url)) === normalizedRealPath(entry)
    );
  } catch {
    const self = path.resolve(fileURLToPath(import.meta.url));
    const invoked = path.resolve(entry);
    return process.platform === 'win32'
      ? self.toLowerCase() === invoked.toLowerCase()
      : self === invoked;
  }
}

if (isDirectExecution()) {
  try {
    main();
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({ ok: false, error: error?.message ?? String(error) })}\n`,
    );
    process.exitCode = 1;
  }
}

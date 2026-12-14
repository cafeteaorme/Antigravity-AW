// Rich zero-dependency safe Markdown & Syntax Highlighter (AW Workbench)
import { ico } from './icons.js';

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SAFE_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|(?:rgb|hsl)a?\(\s*[\d.\s,%/-]+\)|[a-zA-Z]{3,24}|var\(--[a-zA-Z0-9-]+\))$/;

function sanitizeCssColor(val) {
  const s = String(val || '').trim();
  if (!s || s.length > 48) return '';
  return SAFE_COLOR_RE.test(s) ? s : '';
}

function sanitizeInlineStyle(styleStr) {
  const out = [];
  for (const decl of String(styleStr || '').split(';')) {
    const idx = decl.indexOf(':');
    if (idx <= 0) continue;
    const prop = decl.slice(0, idx).trim().toLowerCase();
    const val = decl.slice(idx + 1).trim();
    if (prop === 'color') {
      const c = sanitizeCssColor(val);
      if (c) out.push(`color:${c}`);
    } else if (prop === 'background' || prop === 'background-color') {
      const c = sanitizeCssColor(val);
      if (c) out.push(`background-color:${c};padding:0 4px;border-radius:4px`);
    } else if (prop === 'font-weight' && /^(?:bold|[4-8]00)$/.test(val)) {
      out.push(`font-weight:${val}`);
    }
  }
  return out.join(';');
}

// --- Zero-dependency Single-pass Syntax Highlighter ---
const CODE_KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue',
  'try', 'catch', 'finally', 'throw', 'new', 'class', 'extends', 'super', 'import', 'export', 'from', 'default', 'async',
  'await', 'yield', 'typeof', 'instanceof', 'in', 'of', 'true', 'false', 'null', 'undefined', 'void', 'this', 'static',
  'def', 'elif', 'lambda', 'pass', 'with', 'as', 'None', 'True', 'False', 'and', 'or', 'not', 'is', 'raise', 'global', 'nonlocal',
  'func', 'struct', 'enum', 'protocol', 'actor', 'guard', 'defer', 'mutating', 'private', 'public', 'internal', 'final', 'override',
  'SELECT', 'FROM', 'WHERE', 'JOIN', 'LEFT', 'RIGHT', 'INNER', 'ON', 'GROUP', 'BY', 'ORDER', 'LIMIT', 'INSERT', 'INTO', 'VALUES', 'UPDATE', 'SET', 'DELETE', 'CREATE', 'TABLE', 'AND', 'OR', 'NOT', 'AS', 'DISTINCT',
  'select', 'from', 'where', 'join', 'order', 'group', 'limit', 'insert', 'update', 'delete', 'create', 'table',
  'if', 'then', 'fi', 'elif', 'esac', 'done', 'local', 'export', 'echo', 'exit', 'set',
]);

export function highlightCode(rawCode, langRaw = '') {
  const lang = String(langRaw || '').trim().toLowerCase();
  const escaped = escapeHtml(rawCode);
  if (!escaped) return '';

  if (lang === 'diff' || lang === 'patch') {
    return escaped.split('\n').map((line) => {
      if (line.startsWith('+++') || line.startsWith('---')) return `<span class="tok-meta">${line}</span>`;
      if (line.startsWith('@@')) return `<span class="tok-hunk">${line}</span>`;
      if (line.startsWith('+')) return `<span class="tok-add">${line}</span>`;
      if (line.startsWith('-')) return `<span class="tok-del">${line}</span>`;
      return line;
    }).join('\n');
  }

  if (lang === 'json' || lang === 'jsonc') {
    return escaped.replace(
      /(&quot;(?:\\.|[^&]|&(?!quot;))*?&quot;)(\s*:)?|\b(true|false|null)\b|\b(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b|(\/\/[^\n]*)/g,
      (m, str, colon, kw, num, comment) => {
        if (comment) return `<span class="tok-comment">${comment}</span>`;
        if (str && colon) return `<span class="tok-prop">${str}</span>${colon}`;
        if (str) return `<span class="tok-str">${str}</span>`;
        if (kw) return `<span class="tok-kw">${kw}</span>`;
        if (num) return `<span class="tok-num">${num}</span>`;
        return m;
      },
    );
  }

  if (lang === 'html' || lang === 'xml' || lang === 'svg') {
    return escaped.replace(
      /(&lt;!--[\s\S]*?--&gt;)|(&lt;\/?[a-zA-Z0-9:-]+)([\s\S]*?)(\/?&gt;)/g,
      (m, comment, openTag, attrs, closeTag) => {
        if (comment) return `<span class="tok-comment">${comment}</span>`;
        const hiAttrs = attrs.replace(
          /\b([a-zA-Z_:-][a-zA-Z0-9_:-]*)(=)(&quot;[^&]*?&quot;|&#39;[^&]*?&#39;)/g,
          '<span class="tok-prop">$1</span>$2<span class="tok-str">$3</span>',
        );
        return `<span class="tok-tag">${openTag}</span>${hiAttrs}<span class="tok-tag">${closeTag}</span>`;
      },
    );
  }

  if (lang === 'css' || lang === 'scss') {
    return escaped.replace(
      /(\/\*[\s\S]*?\*\/)|(&quot;[^&]*?&quot;|&#39;[^&]*?&#39;)|(--[a-zA-Z0-9-]+)|((?<!&)#[0-9a-fA-F]{3,8}\b)|(\b\d+(?:\.\d+)?(?:px|rem|em|%|dvh|vh|vw|ms|s|deg)\b)|(@[a-zA-Z-]+)/g,
      (m, comment, str, cssVar, hex, num, atRule) => {
        if (comment) return `<span class="tok-comment">${comment}</span>`;
        if (str) return `<span class="tok-str">${str}</span>`;
        if (cssVar) return `<span class="tok-prop">${cssVar}</span>`;
        if (hex) return `<span class="tok-num">${hex}</span>`;
        if (num) return `<span class="tok-num">${num}</span>`;
        if (atRule) return `<span class="tok-kw">${atRule}</span>`;
        return m;
      },
    );
  }

  if (lang === 'text' || lang === 'txt' || lang === 'plain' || lang === '') {
    return escaped;
  }

  // General-purpose highlighter (JS/TS/Python/Swift/Bash/SQL/Go/Rust/Java)
  // Match strings before comments and guard `#` with `(?<!&)` so HTML entity `&#39;` is never misread as a `#` comment.
  const isHashComment = /^(py|python|sh|bash|zsh|shell|yaml|yml|toml|ruby|rb)$/.test(lang);
  const tokenRe = isHashComment
    ? /(&quot;(?:\\.|[^&]|&(?!quot;))*?&quot;|&#39;(?:\\.|[^&]|&(?!#39;))*?&#39;|`[^`]*?`)|((?<!&)#[^\n]*)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)(\s*\()?/g
    : /(&quot;(?:\\.|[^&]|&(?!quot;))*?&quot;|&#39;(?:\\.|[^&]|&(?!#39;))*?&#39;|`[^`]*?`)|(\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)(\s*\()?/g;

  return escaped.replace(tokenRe, (m, str, comment, num, ident, callParen) => {
    if (str) return `<span class="tok-str">${str}</span>`;
    if (comment) return `<span class="tok-comment">${comment}</span>`;
    if (num) return `<span class="tok-num">${num}</span>`;
    if (ident) {
      if (CODE_KEYWORDS.has(ident)) return `<span class="tok-kw">${ident}</span>${callParen || ''}`;
      if (callParen) return `<span class="tok-fn">${ident}</span>${callParen}`;
      if (/^[A-Z][A-Za-z0-9_]+$/.test(ident)) return `<span class="tok-type">${ident}</span>`;
    }
    return m;
  });
}

function buildCodeBlockHtml(lang, code, idx, streaming = false) {
  const cleanLang = String(lang || '').trim() || 'text';
  const safeLang = escapeHtml(cleanLang);
  const trimmedCode = String(code || '').replace(/\n$/, '');
  const highlighted = highlightCode(trimmedCode, cleanLang);
  return `<div class="md-code-wrap${streaming ? ' is-streaming' : ''}"><div class="md-code-head"><span class="md-code-lang">${safeLang}${streaming ? ' · 生成中' : ''}</span><button type="button" class="md-copy-btn" data-copy-code="${idx}">复制</button></div><pre><code class="lang-${safeLang}">${highlighted}</code></pre></div>`;
}

const FILE_SCHEME = 'fi' + 'le://';
const LOCAL_ROOT_PREFIX_SRC = '(?:~\\/|\\/(?:U[s]ers|home|tmp|private\\/tmp|var\\/folders|Volumes)\\/)';
const LOCAL_FILE_LINK_RE = new RegExp(
  '\\[([^\\]]+)\\]\\((?:&lt;((?:' + FILE_SCHEME + '|' + LOCAL_ROOT_PREFIX_SRC + ')(?:(?!&gt;)[^)\\n])+?)&gt;|((?:' + FILE_SCHEME + '(?:(?!&gt;)[^\\s)\\n])+?|' + LOCAL_ROOT_PREFIX_SRC + '(?:(?!&gt;)[^)\\n])+?)))\\)',
  'g',
);
const BARE_FILE_AUTOLINK_RE = new RegExp('&lt;(' + FILE_SCHEME + '(?:(?!&gt;)[^\\n])+?)&gt;', 'g');
const MD_IMAGE_RE = /!\[([^\]]*)\]\(([^)\n]+?)\)/g;
const CONV_LINK_RE = /\[([^\]]+)\]\(conversation:\/\/([a-zA-Z0-9_-]{6,80})\)/g;
const INLINE_LOCAL_PATH_RE = /^(?:~\/|\/(?:U[s]ers|home|tmp|private\/tmp|var\/folders|Volumes)\/)[^\s"'<>|*?`]+$/;
const LOCAL_PATH_PREFIX_RE = /^(?:~\/|\/(?:U[s]ers|home|tmp|private\/tmp|var\/folders|Volumes)\/)/;
const LOCAL_HTTP_URL_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[0-1])\.\d+\.\d+|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+)(?::\d{1,5})?(?:\/[^\s)]*)?$/i;
const BARE_LOCAL_HTTP_RE = /(^|[\s(>（【])(https?:\/\/(?:localhost|127\.0\.0\.1|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[0-1])\.\d+\.\d+):\d{1,5}(?:\/[^\s<>)\]"'，。；！？、）]*)?)/gi;

function unescapeBasicEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"');
}

function encodeLocalBrowsePath(rawLocalPath) {
  let clean = String(rawLocalPath || '').trim();
  const fileScheme = 'fi' + 'le://';
  if (clean.startsWith(fileScheme)) clean = clean.slice(fileScheme.length);
  clean = clean.replace(/#.*$/, '').replace(/\?.*$/, '');
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // keep raw
  }
  const trimmed = clean.startsWith('/') ? clean.slice(1) : clean;
  const encoded = trimmed.split('/').filter(Boolean).map((seg) => encodeURIComponent(seg)).join('/');
  return `api/fs/browse/${encoded}`;
}

function parseLocalPathAndLines(rawPathStr) {
  let clean = String(rawPathStr || '').trim();
  let lineStart = 0;
  let lineEnd = 0;
  const hashLine = clean.match(/#L(\d+)(?:-L?(\d+))?$/i);
  if (hashLine) {
    lineStart = Number.parseInt(hashLine[1], 10) || 0;
    lineEnd = Number.parseInt(hashLine[2] || hashLine[1], 10) || lineStart;
    clean = clean.slice(0, -hashLine[0].length);
  } else {
    const colonLine = clean.match(/:(\d+)(?:-(\d+))?$/);
    if (colonLine) {
      lineStart = Number.parseInt(colonLine[1], 10) || 0;
      lineEnd = Number.parseInt(colonLine[2] || colonLine[1], 10) || lineStart;
      clean = clean.slice(0, -colonLine[0].length);
    }
  }
  return { clean, lineStart, lineEnd };
}

function buildLocalFileChipHtml(labelHtml, cleanPath, lineStart, lineEnd, extraClass = '') {
  const lineAttrs = lineStart > 0
    ? ` data-line-start="${lineStart}" data-line-end="${lineEnd || lineStart}"`
    : '';
  const lineBadge = lineStart > 0
    ? `<span class="md-file-line-tag">L${lineStart}${lineEnd && lineEnd !== lineStart ? `-${lineEnd}` : ''}</span>`
    : '';
  const cls = `md-file-chip is-clickable${extraClass ? ` ${extraClass}` : ''}`;
  return `<button type="button" class="${cls}" data-local-file="${escapeHtml(cleanPath)}"${lineAttrs} title="点击打开电脑本地文件：${escapeHtml(cleanPath)}">${ico('fileText', 'ico-xs')}<span>${labelHtml}</span>${lineBadge}</button>`;
}

function renderInlineImpl(raw, tokens = [], depth = 0) {
  const stash = (html) => {
    const id = tokens.length;
    tokens.push(html);
    return `\u0000T${id}\u0000`;
  };

  let src = String(raw ?? '');
  if (depth === 0) {
    // Strip NUL bytes at top-level entry to prevent sentinel injection
    src = src.replace(/\u0000/g, '');
  }

  // 1. Protect inline code first (upgrade clear local file paths into clickable file chips)
  src = src.replace(/`([^`\n]+)`/g, (_, code) => {
    const trimmed = String(code || '').trim();
    if (trimmed.length >= 4 && trimmed.length <= 400 && INLINE_LOCAL_PATH_RE.test(trimmed)) {
      const { clean, lineStart, lineEnd } = parseLocalPathAndLines(trimmed);
      if (clean.length >= 4) {
        return stash(buildLocalFileChipHtml(escapeHtml(trimmed), clean, lineStart, lineEnd, 'is-inline-path'));
      }
    }
    return stash(`<code>${escapeHtml(code)}</code>`);
  });

  // 2. Whitelisted safe rich-text coloring & semantic tags before HTML escaping
  if (depth < 6) {
    src = src.replace(/<span\s+style=(["'])(.*?)\1\s*>([\s\S]*?)<\/span>/gi, (_, _q, style, inner) => {
      const safeStyle = sanitizeInlineStyle(style);
      if (!safeStyle) return inner;
      return stash(`<span class="md-colored" style="${safeStyle}">${renderInlineImpl(inner, tokens, depth + 1)}</span>`);
    });
    src = src.replace(/<font\s+color=(["']?)([^"'>\s]+)\1\s*>([\s\S]*?)<\/font>/gi, (_, _q, color, inner) => {
      const safeColor = sanitizeCssColor(color);
      if (!safeColor) return inner;
      return stash(`<span class="md-colored" style="color:${safeColor}">${renderInlineImpl(inner, tokens, depth + 1)}</span>`);
    });
    src = src.replace(/<mark>([\s\S]*?)<\/mark>/gi, (_, inner) => stash(`<mark class="md-mark">${renderInlineImpl(inner, tokens, depth + 1)}</mark>`));
    src = src.replace(/<kbd>([\s\S]*?)<\/kbd>/gi, (_, inner) => stash(`<kbd class="md-kbd">${escapeHtml(inner)}</kbd>`));
    src = src.replace(/<u>([\s\S]*?)<\/u>/gi, (_, inner) => stash(`<span class="md-underline">${renderInlineImpl(inner, tokens, depth + 1)}</span>`));
    src = src.replace(/<sup>([\s\S]*?)<\/sup>/gi, (_, inner) => stash(`<sup>${escapeHtml(inner)}</sup>`));
    src = src.replace(/<sub>([\s\S]*?)<\/sub>/gi, (_, inner) => stash(`<sub>${escapeHtml(inner)}</sub>`));
  }

  // 3. Escape remaining raw HTML
  let s = escapeHtml(src);

  // 3b. Markdown images ![alt](url or local path "optional title") — render local images via same-origin browse route + lightbox
  s = s.replace(MD_IMAGE_RE, (full, alt, rawTarget) => {
    let target = String(rawTarget || '').trim();
    // Strip optional Markdown image title ("title" or 'title')
    target = target.replace(/\s+(?:&quot;[^&]*(?:&(?!quot;)[^&]*)*&quot;|&#39;[^&]*(?:&(?!#39;)[^&]*)*&#39;)\s*$/, '').trim();
    if (target.startsWith('&lt;') && target.endsWith('&gt;')) {
      target = target.slice(4, -4).trim();
    }
    const unescaped = unescapeBasicEntities(target);
    let srcUrl = '';
    if (unescaped.startsWith(FILE_SCHEME) || INLINE_LOCAL_PATH_RE.test(unescaped) || LOCAL_PATH_PREFIX_RE.test(unescaped)) {
      srcUrl = encodeLocalBrowsePath(unescaped);
    } else if (/^https?:\/\//i.test(unescaped) || unescaped.startsWith('api/')) {
      srcUrl = unescaped;
    } else {
      return full;
    }
    const safeSrc = escapeHtml(srcUrl);
    return stash(`<span class="md-inline-img-wrap"><img class="md-inline-img" src="${safeSrc}" alt="${alt}" data-lightbox="${safeSrc}" data-action="lightbox" data-src="${safeSrc}" loading="lazy" />${alt ? `<span class="md-inline-img-cap">${alt}</span>` : ''}</span>`);
  });

  // 4. Local workspace URI / absolute path links rendered as clickable file chips
  s = s.replace(LOCAL_FILE_LINK_RE, (_, label, angleUri, plainUri) => {
    const rawUnescaped = unescapeBasicEntities(String(angleUri || plainUri || '').trim());
    let decoded = rawUnescaped.startsWith(FILE_SCHEME) ? rawUnescaped.slice(FILE_SCHEME.length) : rawUnescaped;
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // keep raw
    }
    const { clean, lineStart, lineEnd } = parseLocalPathAndLines(decoded);
    return stash(buildLocalFileChipHtml(label, clean, lineStart, lineEnd));
  });

  // 4a. Bare angle-bracket local-file autolinks (including paths with spaces)
  s = s.replace(BARE_FILE_AUTOLINK_RE, (_, rawUri) => {
    const rawUnescaped = unescapeBasicEntities(String(rawUri || '').trim());
    let decoded = rawUnescaped.startsWith(FILE_SCHEME) ? rawUnescaped.slice(FILE_SCHEME.length) : rawUnescaped;
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // keep raw
    }
    const { clean, lineStart, lineEnd } = parseLocalPathAndLines(decoded);
    const label = escapeHtml(clean.split('/').filter(Boolean).pop() || clean);
    return stash(buildLocalFileChipHtml(label, clean, lineStart, lineEnd));
  });

  // 4b. Internal conversation:// deep links
  s = s.replace(CONV_LINK_RE, (_, label, convId) => {
    return stash(`<button type="button" class="md-conv-chip is-clickable" data-conv-link="${escapeHtml(convId)}" title="站内切换到该会话">${ico('chat', 'ico-xs')}<span>${label}</span></button>`);
  });

  // 5. Standard web / relative links [label](url) — detect local/LAN HTTP previews for smart routing
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+|\/[^\s)]+)\)/g, (_, label, url) => {
    const rawHref = unescapeBasicEntities(url);
    if (LOCAL_HTTP_URL_RE.test(rawHref)) {
      return stash(`<a class="md-local-http-link" href="${url}" data-local-http-url="${url}" target="_blank" rel="noopener noreferrer">${label}<span class="md-link-route-tag">本机服务</span></a>`);
    }
    return stash(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`);
  });

  // 5b. Bare local/LAN HTTP service URLs (e.g. http://127.0.0.1:8792/index.html)
  s = s.replace(BARE_LOCAL_HTTP_RE, (_, lead, url) => {
    return `${lead}${stash(`<a class="md-local-http-link" href="${url}" data-local-http-url="${url}" target="_blank" rel="noopener noreferrer">${url}<span class="md-link-route-tag">本机服务</span></a>`)}`;
  });

  // 6. ==highlight== syntax
  s = s.replace(/==([^=\n]+)==/g, '<mark class="md-mark">$1</mark>');

  // 7. Bold, italic, strike
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([^_\n]+)__/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');

  // 8. Restore protected tokens only at top level (supports nested tokens cleanly)
  if (depth === 0) {
    let guard = 0;
    while (/\u0000T\d+\u0000/.test(s) && guard < 10) {
      s = s.replace(/\u0000T(\d+)\u0000/g, (_, i) => tokens[Number(i)] ?? '');
      guard += 1;
    }
  }
  return s;
}

function renderInline(raw) {
  return renderInlineImpl(raw, [], 0);
}

const ALERT_META = {
  NOTE: { cls: 'note', label: '说明', icon: 'info' },
  TIP: { cls: 'tip', label: '建议', icon: 'sparkles' },
  IMPORTANT: { cls: 'important', label: '重要', icon: 'zap' },
  WARNING: { cls: 'warning', label: '警告', icon: 'alertTriangle' },
  CAUTION: { cls: 'caution', label: '高风险', icon: 'shieldAlert' },
};

function renderListItems(rawLines, ordered = false) {
  const tag = ordered ? 'ol' : 'ul';
  const itemsHtml = rawLines.map((raw) => {
    const indentMatch = raw.match(/^(\s*)/);
    const indentSpaces = indentMatch ? indentMatch[1].length : 0;
    const level = Math.min(3, Math.floor(indentSpaces / 2));
    const stripped = ordered
      ? raw.replace(/^\s*\d+\.\s+/, '')
      : raw.replace(/^\s*[-*+]\s+/, '');
    const taskMatch = !ordered ? stripped.match(/^\[( |x|X)\]\s+(.*)$/) : null;
    if (taskMatch) {
      const done = taskMatch[1].toLowerCase() === 'x';
      return `<li class="md-task-item${done ? ' is-done' : ''}" data-indent="${level}"><span class="md-task-box${done ? ' checked' : ''}" aria-hidden="true">${done ? ico('check', 'ico-xs') : ''}</span><span>${renderInline(taskMatch[2])}</span></li>`;
    }
    return `<li${level > 0 ? ` class="md-sub-li" data-indent="${level}"` : ''}>${renderInline(stripped)}</li>`;
  }).join('');
  return `<${tag}>${itemsHtml}</${tag}>`;
}

export function renderMarkdown(md) {
  const text = String(md ?? '').replace(/\u0000/g, '').replace(/\r\n/g, '\n');
  if (!text.trim()) return '';

  // Extract closed fenced code blocks first
  const blocks = [];
  let withPlaceholders = text.replace(/```([a-zA-Z0-9_+-]*)[ \t]*\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = blocks.length;
    blocks.push(buildCodeBlockHtml(lang, code, idx, false));
    return `\n\u0000B${idx}\u0000\n`;
  });

  // Handle streaming unclosed fenced code block cleanly so long code never flickers back to plain text
  const unclosedMatch = withPlaceholders.match(/(?:^|\n)```([a-zA-Z0-9_+-]*)[ \t]*\n([\s\S]*)$/);
  if (unclosedMatch) {
    const idx = blocks.length;
    blocks.push(buildCodeBlockHtml(unclosedMatch[1], unclosedMatch[2], idx, true));
    const cutPos = unclosedMatch.index + (unclosedMatch[0].startsWith('\n') ? 1 : 0);
    withPlaceholders = `${withPlaceholders.slice(0, cutPos)}\n\u0000B${idx}\u0000\n`;
  }

  const lines = withPlaceholders.split('\n');
  const out = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    const blockMatch = trimmed.match(/^\u0000B(\d+)\u0000$/);
    if (blockMatch) {
      out.push(blocks[Number(blockMatch[1])]);
      i++;
      continue;
    }

    // Headings
    const hMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (hMatch) {
      const lvl = hMatch[1].length;
      out.push(`<h${lvl}>${renderInline(hMatch[2])}</h${lvl}>`);
      i++;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      out.push('<hr/>');
      i++;
      continue;
    }

    // Blockquote & GFM Alerts (> [!NOTE] / [!TIP] / [!IMPORTANT] / [!WARNING] / [!CAUTION])
    if (trimmed.startsWith('>')) {
      const qLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        qLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      const alertMatch = qLines[0]?.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
      if (alertMatch) {
        const meta = ALERT_META[alertMatch[1].toUpperCase()] || ALERT_META.NOTE;
        const firstRest = alertMatch[2]?.trim();
        const bodyLines = firstRest ? [firstRest, ...qLines.slice(1)] : qLines.slice(1);
        out.push(
          `<div class="md-alert md-alert-${meta.cls}"><div class="md-alert-head">${ico(meta.icon, 'ico-sm')}<span>${meta.label}</span></div><div class="md-alert-body">${bodyLines.map(renderInline).join('<br/>')}</div></div>`,
        );
      } else {
        out.push(`<blockquote>${qLines.map(renderInline).join('<br/>')}</blockquote>`);
      }
      continue;
    }

    // Table
    if (trimmed.includes('|') && i + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s|:-]*$/.test(lines[i + 1])) {
      const parseRow = (r) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const headers = parseRow(lines[i]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().includes('|') && !lines[i].trim().startsWith('\u0000B')) {
        rows.push(parseRow(lines[i]));
        i++;
      }
      const thead = `<thead><tr>${headers.map((h) => `<th>${renderInline(h)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows.map((r) => `<tr>${headers.map((_, idx) => `<td>${renderInline(r[idx] || '')}</td>`).join('')}</tr>`).join('')}</tbody>`;
      out.push(`<div class="md-table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Unordered list (including task checkboxes and nested items)
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        items.push(lines[i]);
        i++;
      }
      out.push(renderListItems(items, false));
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i]);
        i++;
      }
      out.push(renderListItems(items, true));
      continue;
    }

    // Paragraph
    const pLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^\u0000B\d+\u0000$/.test(lines[i].trim()) &&
      !/^(#{1,6}\s+|>\s?|[-*+]\s+|\d+\.\s+|(-{3,}|\*{3,})$)/.test(lines[i].trim())
    ) {
      pLines.push(lines[i]);
      i++;
    }
    out.push(`<p>${pLines.map(renderInline).join('<br/>')}</p>`);
  }

  return out.join('\n');
}

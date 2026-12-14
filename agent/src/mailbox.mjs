// Finds a confirmation link in a local .mbox export. Reads files only; never talks to a mail server.

function unfold(headerBlock) {
  const headers = {};
  for (const line of headerBlock.replace(/\r?\n[ \t]+/gu, ' ').split(/\r?\n/u)) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
    }
  }
  return headers;
}

function splitHeaderBody(text) {
  const match = /\r?\n\r?\n/u.exec(text);
  return match ? [text.slice(0, match.index), text.slice(match.index + match[0].length)] : [text, ''];
}

function decodeBody(body, encoding) {
  const kind = (encoding ?? '').toLowerCase();
  if (kind === 'quoted-printable') {
    return body
      .replace(/=\r?\n/gu, '')
      .replace(/=([0-9A-Fa-f]{2})/gu, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
  }
  if (kind === 'base64') {
    return Buffer.from(body.replace(/\s+/gu, ''), 'base64').toString('utf8');
  }
  return body;
}

function textParts(headers, body) {
  const boundary = /boundary="?([^";\s]+)"?/iu.exec(headers['content-type'] ?? '')?.[1];
  if (!boundary) {
    return [decodeBody(body, headers['content-transfer-encoding'])];
  }
  return body
    .split(`--${boundary}`)
    .slice(1)
    .map((part) => splitHeaderBody(part.replace(/^\r?\n/u, '')))
    .filter(([head]) => /text\//iu.test(unfold(head)['content-type'] ?? 'text/plain'))
    .map(([head, partBody]) => decodeBody(partBody, unfold(head)['content-transfer-encoding']));
}

/** Same origin as the prefix and under its path. Comparing text alone would accept https://broker.example.evil.net for https://broker.example. */
function isUnderPrefix(link, urlPrefix) {
  if (!URL.canParse(link) || !URL.canParse(urlPrefix)) {
    return false;
  }
  const prefix = new URL(urlPrefix);
  const url = new URL(link);
  return url.origin === prefix.origin && url.href.startsWith(prefix.href);
}

/**
 * Newest link starting with `urlPrefix` in a message whose From or Subject contains `contains`
 * and whose Date is at or after `since` (a Date). Returns null when there is none.
 */
export function findEmailLink(mboxText, { contains, urlPrefix, since }) {
  const needle = contains.toLowerCase();
  let best = null;

  for (const message of mboxText.split(/^From .*\r?\n/mu)) {
    const [headerBlock, body] = splitHeaderBody(message);
    const headers = unfold(headerBlock);
    const sentAt = Date.parse(headers.date ?? '');
    if (!Number.isFinite(sentAt) || sentAt < since.getTime()) {
      continue;
    }
    if (!`${headers.from ?? ''} ${headers.subject ?? ''}`.toLowerCase().includes(needle)) {
      continue;
    }

    const links = textParts(headers, body)
      .flatMap((text) => text.match(/https?:\/\/[^\s"'<>)]+/gu) ?? [])
      .map((link) => link.replace(/&amp;/gu, '&'))
      .filter((link) => isUnderPrefix(link, urlPrefix));
    if (links.length > 0 && (best === null || sentAt >= best.sentAt)) {
      best = { sentAt, link: links[0] };
    }
  }

  return best?.link ?? null;
}

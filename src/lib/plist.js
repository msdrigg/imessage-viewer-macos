// Minimal Apple property-list reader + NSKeyedArchiver unarchiver.
//
// We shell out to `plutil` (always present on macOS) to normalize any plist
// (binary or otherwise) into XML1, then parse that XML subset ourselves. JSON
// conversion can't be used because keyed archives embed NSData blobs.
import { execFileSync } from 'node:child_process';

export class UID {
  constructor(n) {
    this.n = n;
  }
}

function decodeEntities(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(parseInt(d, 10)))
    .replace(/&amp;/g, '&');
}

// Tokenize the XML into a flat list of tags / text, then build a value tree.
function parseXmlPlist(xml) {
  const bodyStart = xml.indexOf('<plist');
  const inner = bodyStart >= 0 ? xml.slice(xml.indexOf('>', bodyStart) + 1) : xml;
  const tokens = [];
  const re = /<(\/?)([a-zA-Z0-9$#]+)([^>]*?)(\/?)>|([^<]+)/g;
  let m;
  while ((m = re.exec(inner)) !== null) {
    if (m[2] !== undefined && m[2] !== '') {
      tokens.push({ close: m[1] === '/', name: m[2], selfClose: m[4] === '/' });
    } else if (m[5] !== undefined) {
      const text = m[5];
      if (text.trim() !== '' || /[^\s]/.test(text)) tokens.push({ text });
    }
  }

  let i = 0;
  function parseValue() {
    // skip whitespace-only text tokens
    while (i < tokens.length && tokens[i].text !== undefined && tokens[i].text.trim() === '') i++;
    const t = tokens[i];
    if (!t) return null;
    if (t.text !== undefined) {
      i++;
      return decodeEntities(t.text);
    }
    const name = t.name;
    if (t.selfClose) {
      i++;
      if (name === 'true') return true;
      if (name === 'false') return false;
      if (name === 'dict') return {};
      if (name === 'array') return [];
      if (name === 'string') return '';
      return null;
    }
    i++; // consume open tag
    if (name === 'dict') {
      const obj = {};
      const keys = [];
      while (i < tokens.length && !(tokens[i].close && tokens[i].name === 'dict')) {
        // expect <key>
        while (i < tokens.length && tokens[i].text !== undefined && tokens[i].text.trim() === '') i++;
        if (tokens[i] && tokens[i].name === 'key' && !tokens[i].close) {
          i++; // <key>
          const keyText = tokens[i] && tokens[i].text !== undefined ? decodeEntities(tokens[i].text) : '';
          if (tokens[i] && tokens[i].text !== undefined) i++;
          // </key>
          if (tokens[i] && tokens[i].close && tokens[i].name === 'key') i++;
          const val = parseValue();
          obj[keyText] = val;
          keys.push(keyText);
        } else {
          i++;
        }
      }
      if (tokens[i] && tokens[i].close && tokens[i].name === 'dict') i++;
      // CF$UID dict form
      if (keys.length === 1 && keys[0] === 'CF$UID') return new UID(Number(obj['CF$UID']));
      return obj;
    }
    if (name === 'array') {
      const arr = [];
      while (i < tokens.length && !(tokens[i].close && tokens[i].name === 'array')) {
        while (i < tokens.length && tokens[i].text !== undefined && tokens[i].text.trim() === '') i++;
        if (tokens[i] && tokens[i].close && tokens[i].name === 'array') break;
        arr.push(parseValue());
      }
      if (tokens[i] && tokens[i].close && tokens[i].name === 'array') i++;
      return arr;
    }
    // simple scalar element: read text until close tag
    let text = '';
    while (i < tokens.length && !(tokens[i].close && tokens[i].name === name)) {
      if (tokens[i].text !== undefined) text += tokens[i].text;
      i++;
    }
    if (tokens[i] && tokens[i].close && tokens[i].name === name) i++;
    if (name === 'integer') return parseInt(text.trim(), 10);
    if (name === 'real') return parseFloat(text.trim());
    if (name === 'string') return decodeEntities(text);
    if (name === 'data') return Buffer.from(text.replace(/\s/g, ''), 'base64');
    if (name === 'date') return text.trim();
    return decodeEntities(text);
  }

  return parseValue();
}

/** Parse any plist buffer into a JS value (UIDs become UID instances). */
export function parsePlist(buffer) {
  const xml = execFileSync('plutil', ['-convert', 'xml1', '-o', '-', '-'], {
    input: buffer,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['pipe', 'pipe', 'ignore'], // suppress plutil's stderr on non-plist blobs
  }).toString('utf-8');
  return parseXmlPlist(xml);
}

/**
 * Resolve an NSKeyedArchiver plist into a plain object graph.
 * NSString/NSURL -> string, NSDictionary/NSArray -> js, NSData -> Buffer,
 * unknown classes -> their raw dict (with $class stripped).
 */
export function unarchive(buffer) {
  const root = parsePlist(buffer);
  if (!root || typeof root !== 'object' || !Array.isArray(root['$objects'])) return root;
  const objects = root['$objects'];
  const seen = new Map();

  function resolve(node) {
    if (node instanceof UID) {
      const idx = node.n;
      if (seen.has(idx)) return seen.get(idx);
      const target = objects[idx];
      const placeholder = {};
      seen.set(idx, placeholder);
      const resolved = resolveObject(target);
      seen.set(idx, resolved);
      return resolved;
    }
    if (Array.isArray(node)) return node.map(resolve);
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) out[k] = resolve(v);
      return out;
    }
    return node;
  }

  function resolveObject(obj) {
    if (obj === '$null') return null;
    if (obj instanceof UID) return resolve(obj);
    if (Array.isArray(obj)) return obj.map(resolve);
    if (Buffer.isBuffer(obj)) return obj;
    if (obj && typeof obj === 'object') {
      const cls = obj['$class'] instanceof UID ? objects[obj['$class'].n] : null;
      const clsName = cls && cls['$classname'];
      if (clsName === 'NSString' || clsName === 'NSMutableString') return obj['NS.string'] ?? '';
      if (clsName === 'NSURL') {
        const rel = resolve(obj['NS.relative']);
        return typeof rel === 'string' ? rel : rel;
      }
      if (clsName === 'NSArray' || clsName === 'NSMutableArray') {
        return (obj['NS.objects'] || []).map(resolve);
      }
      if (clsName === 'NSDictionary' || clsName === 'NSMutableDictionary') {
        const keys = (obj['NS.keys'] || []).map(resolve);
        const vals = (obj['NS.objects'] || []).map(resolve);
        const d = {};
        keys.forEach((k, idx) => (d[k] = vals[idx]));
        return d;
      }
      if (clsName === 'NSData' || clsName === 'NSMutableData') return obj['NS.data'];
      // Generic object: resolve members, drop archiver bookkeeping.
      const out = { __class: clsName || undefined };
      for (const [k, v] of Object.entries(obj)) {
        if (k === '$class') continue;
        out[k] = resolve(v);
      }
      return out;
    }
    return obj;
  }

  return resolve(root['$top']);
}

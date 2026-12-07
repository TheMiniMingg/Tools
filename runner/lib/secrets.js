// runner/lib/secrets.js
//
// Keys never reach stored records, summaries or artifacts. Two guards:
//   checkKey()  refuses a key with characters an HTTP header can't carry
//               (a pasted newline, space or smart quote), with a fixed
//               message that never includes the key, before any request.
//   redact()    replaces every known secret, and any bearer or x-api-key
//               value, in text that is about to be written anywhere.

const SECRET_ENV = ["ANTHROPIC_API_KEY", "MCP_OWNER_KEY", "DATA_REPO_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"];
// Printable ASCII without spaces, quotes or backslashes (a quote or
// backslash can't be a key character and would break JSON or shell quoting).
const KEY_RE = /^[\x21\x23-\x5b\x5d-\x7e]+$/;

export function checkKey(name, value) {
  if (value == null || value === "") return { ok: false, message: `${name} is not set` };
  if (!KEY_RE.test(value)) return { ok: false, message: `${name} contains a space, line break, quote, backslash or non-ASCII character; paste it again without them` };
  return { ok: true };
}

export function knownSecrets(env = process.env) {
  const out = [];
  for (const k of SECRET_ENV) {
    const v = env[k];
    if (typeof v !== "string" || v.length < 6) continue;
    out.push(v);
    // Also the pieces a header error might echo (split at whitespace).
    for (const part of v.split(/\s+/)) if (part.length >= 6 && part !== v) out.push(part);
  }
  return out.sort((a, b) => b.length - a.length);
}

export function redact(value, secrets = knownSecrets()) {
  if (value == null) return value;
  let s = typeof value === "string" ? value : String(value?.message ?? value);
  for (const sec of secrets) if (sec) s = s.split(sec).join("[redacted]");
  s = s.replace(/(bearer\s+)[^\s"',;]+/gi, "$1[redacted]");
  s = s.replace(/(x-api-key["']?\s*[:=]\s*["']?)[^\s"',;]+/gi, "$1[redacted]");
  s = s.replace(/\bsk-ant-[A-Za-z0-9_-]{6,}/g, "[redacted]");
  return s;
}

// Redact every string inside a JSON-able value (for artifacts and summaries).
export function redactDeep(value, secrets = knownSecrets()) {
  if (typeof value === "string") return redact(value, secrets);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, secrets));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, secrets);
    return out;
  }
  return value;
}

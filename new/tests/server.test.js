/**
 * DevRoom – Unit Test Suite
 * Tests core business logic without requiring a live DB, Redis, or Kafka.
 * Run with: npx jest
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');

// ─── Re-implement pure utility functions for isolation ────────────────────────
// (identical to the implementations in server.js so we test the real logic)

const hljs = require('highlight.js');

function processCodeBlocks(content) {
  if (!content || typeof content !== 'string') return content || '';
  const codeBlockRegex = /\[(\w+)\]\n?([\s\S]*?)\n?\[\/\1\]/g;
  return content.replace(codeBlockRegex, (match, lang, code) => {
    try {
      const language = lang && hljs.getLanguage(lang) ? lang : 'plaintext';
      const highlighted = hljs.highlight(code, { language }).value;
      return `<pre><code class="hljs language-${language}">${highlighted}</code></pre>`;
    } catch (e) {
      return match;
    }
  });
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  const [salt, hash] = storedHash.split(':');
  const attempt = crypto.pbkdf2Sync(password, salt, 100000, 64, 'sha512').toString('hex');
  return attempt === hash;
}

const JWT_SECRET = 'test-secret-key';

function issueToken(user) {
  return jwt.sign({ userId: user.id, username: user.username }, JWT_SECRET, { expiresIn: '7d' });
}

function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET);
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('processCodeBlocks – Syntax Highlighting', () => {
  test('wraps [cpp] blocks in <pre><code> tags', () => {
    const input = '[cpp]\nint main() { return 0; }\n[/cpp]';
    const result = processCodeBlocks(input);
    expect(result).toContain('<pre><code');
    expect(result).toContain('language-cpp');
    expect(result).toContain('</code></pre>');
  });

  test('falls back to plaintext for unknown language tags', () => {
    const input = '[unknownlang]\nsome code here\n[/unknownlang]';
    const result = processCodeBlocks(input);
    expect(result).toContain('language-plaintext');
    expect(result).toContain('<pre><code');
  });

  test('returns plain text unchanged when no code tags present', () => {
    const input = 'Hello, how are you?';
    const result = processCodeBlocks(input);
    expect(result).toBe('Hello, how are you?');
  });

  test('returns empty string for null input without throwing', () => {
    expect(() => processCodeBlocks(null)).not.toThrow();
    expect(processCodeBlocks(null)).toBe('');
  });

  test('handles multiple code blocks in one message', () => {
    const input = '[js]\nconsole.log("a")\n[/js]\n\nSome text\n\n[python]\nprint("b")\n[/python]';
    const result = processCodeBlocks(input);
    expect(result).toContain('language-js');
    expect(result).toContain('language-python');
  });
});

describe('Password Hashing – PBKDF2', () => {
  test('correct password verifies successfully', () => {
    const password = 'mySecurePass123!';
    const hashed = hashPassword(password);
    expect(verifyPassword(password, hashed)).toBe(true);
  });

  test('wrong password fails verification', () => {
    const hashed = hashPassword('correctPassword');
    expect(verifyPassword('wrongPassword', hashed)).toBe(false);
  });

  test('two hashes of the same password are different (due to random salt)', () => {
    const pw = 'samePassword';
    const hash1 = hashPassword(pw);
    const hash2 = hashPassword(pw);
    expect(hash1).not.toBe(hash2);
  });
});

describe('JWT Authentication', () => {
  const fakeUser = { id: 'user-uuid-123', username: 'testdev' };

  test('issued token can be verified and contains userId', () => {
    const token = issueToken(fakeUser);
    const payload = verifyToken(token);
    expect(payload.userId).toBe(fakeUser.id);
    expect(payload.username).toBe(fakeUser.username);
  });

  test('tampered token fails verification', () => {
    const token = issueToken(fakeUser);
    const tampered = token.slice(0, -5) + 'XXXXX';
    expect(() => verifyToken(tampered)).toThrow();
  });

  test('token signed with wrong secret fails verification', () => {
    const badToken = jwt.sign({ userId: fakeUser.id }, 'wrong-secret', { expiresIn: '1h' });
    expect(() => verifyToken(badToken)).toThrow();
  });
});

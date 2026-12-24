import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { encryptValue, encryptWithKey, decryptValue, validateEncryptionConfig } from './crypto.js';

describe('Crypto Infra', () => {
  it('encrypts and decrypts a value correctly (v1 format)', () => {
    const secret = 'super-secret-value';
    const encrypted = encryptValue(secret);
    assert.ok(encrypted.startsWith('v1:'), 'Ciphertext should start with v1:');

    const decrypted = decryptValue(encrypted);
    assert.equal(decrypted, secret);
  });

  it('decrypts a real valid legacy (unversioned iv:tag:data) ciphertext', () => {
    const key = Buffer.from(process.env.ENCRYPTION_KEY ?? '', 'hex');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    const encrypted = Buffer.concat([
      cipher.update('legacy-plaintext-value', 'utf8'),
      cipher.final(),
    ]);
    const authTag = cipher.getAuthTag();
    const legacyCiphertext = `${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`;

    assert.equal(legacyCiphertext.startsWith('v1:'), false);
    assert.equal(decryptValue(legacyCiphertext), 'legacy-plaintext-value');
  });

  it('rejects malformed legacy and v1 ciphertext formats', () => {
    assert.throws(
      () => decryptValue('not-enough-parts'),
      /Decryption failed: invalid legacy data format/
    );
    assert.throws(() => decryptValue('v1:only:two'), /Decryption failed: invalid v1 data format/);
    assert.throws(() => decryptValue('a:b:c'), /Decryption failed: invalid data or wrong key/);
  });

  it('supports key rotation with explicit old/new keys (re-encrypts under new key)', () => {
    const previousKey = Buffer.alloc(32, 0xaa);
    const currentKey = Buffer.alloc(32, 0xbb);

    const oldCiphertext = encryptWithKey('rotate-me', previousKey);
    assert.throws(
      () => decryptValue(oldCiphertext, currentKey),
      /Decryption failed: invalid data or wrong key/
    );

    const plaintext = decryptValue(oldCiphertext, previousKey);
    assert.equal(plaintext, 'rotate-me');

    const newCiphertext = encryptWithKey(plaintext, currentKey);
    assert.ok(newCiphertext.startsWith('v1:'));
    assert.equal(decryptValue(newCiphertext, currentKey), 'rotate-me');
    assert.throws(
      () => decryptValue(newCiphertext, previousKey),
      /Decryption failed: invalid data or wrong key/
    );
  });

  it('detects AES-GCM ciphertext and auth-tag tampering', () => {
    const encrypted = encryptValue('tamper-sensitive-data');
    const [version, ivB64, tagB64, dataB64] = encrypted.split(':');

    // Flip a byte in the ciphertext payload
    const dataBuf = Buffer.from(dataB64, 'base64');
    dataBuf[0] ^= 0xff;
    const tamperedData = `${version}:${ivB64}:${tagB64}:${dataBuf.toString('base64')}`;
    assert.throws(() => decryptValue(tamperedData), /Decryption failed: invalid data or wrong key/);

    // Flip a byte in the authentication tag
    const tagBuf = Buffer.from(tagB64, 'base64');
    tagBuf[0] ^= 0x01;
    const tamperedTag = `${version}:${ivB64}:${tagBuf.toString('base64')}:${dataB64}`;
    assert.throws(() => decryptValue(tamperedTag), /Decryption failed: invalid data or wrong key/);
  });

  it('validates encryption config successfully', () => {
    assert.doesNotThrow(() => validateEncryptionConfig());
  });
});

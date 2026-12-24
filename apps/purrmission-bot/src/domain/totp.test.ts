import { test, describe } from 'node:test';
import assert from 'node:assert';
import {
  TOTP_PERIOD_SECONDS,
  createTOTPAccountFromSecret,
  generateTOTPCode,
  generateTOTPCodeWithExpiry,
  getTOTPWindowInfo,
} from './totp.js';

describe('Bypassing spaces in TOTP secrets', () => {
  const accountBase = {
    ownerDiscordUserId: 'user-123',
    accountName: 'Test Account',
    issuer: undefined,
  };

  test('should accept a valid Base32 secret without spaces', () => {
    const validSecret = 'JBSWY3DPEHPK3PXP'; // Base32 for 'Hello!'
    const account = createTOTPAccountFromSecret(
      accountBase.ownerDiscordUserId,
      accountBase.accountName,
      validSecret,
      accountBase.issuer
    );
    assert.strictEqual(account.secret, validSecret);
  });

  test('should accept a valid Base32 secret with spaces', () => {
    const secretWithSpaces = 'JBSWY 3DPEH PK3PX P';
    const expectedSecret = 'JBSWY3DPEHPK3PXP';
    const account = createTOTPAccountFromSecret(
      accountBase.ownerDiscordUserId,
      accountBase.accountName,
      secretWithSpaces,
      accountBase.issuer
    );
    assert.strictEqual(account.secret, expectedSecret);
  });

  test('should accept a valid Base32 secret with multiple spaces', () => {
    const secretWithSpaces = '  JBSWY   3DPEH   PK3PX   P  ';
    const expectedSecret = 'JBSWY3DPEHPK3PXP';
    const account = createTOTPAccountFromSecret(
      accountBase.ownerDiscordUserId,
      accountBase.accountName,
      secretWithSpaces,
      accountBase.issuer
    );
    assert.strictEqual(account.secret, expectedSecret);
  });

  test('should throw error for invalid Base32 characters even with spaces', () => {
    const invalidSecret = 'JBSWY 3DPEH PK3PX 1'; // '1' is not valid Base32
    assert.throws(() => {
      createTOTPAccountFromSecret(
        accountBase.ownerDiscordUserId,
        accountBase.accountName,
        invalidSecret,
        accountBase.issuer
      );
    }, /Invalid TOTP secret format \(Base32 expected\)/);
  });

  test('should accept mixed whitespace characters', () => {
    const secretWithMixedWhitespace = 'JBSWY\n3DPEH\tPK3PX\r\n P';
    const expectedSecret = 'JBSWY3DPEHPK3PXP';
    const account = createTOTPAccountFromSecret(
      accountBase.ownerDiscordUserId,
      accountBase.accountName,
      secretWithMixedWhitespace,
      accountBase.issuer
    );
    assert.strictEqual(account.secret, expectedSecret);
  });
});

describe('TOTP expiry window helpers', () => {
  test('getTOTPWindowInfo computes remaining seconds and Unix boundary cleanly', () => {
    // 1_700_000_010 % 30 === 0, so 1_700_000_020 % 30 === 10 -> 20s remaining
    const midWindow = getTOTPWindowInfo(1_700_000_020_000);
    assert.strictEqual(midWindow.periodSeconds, TOTP_PERIOD_SECONDS);
    assert.strictEqual(midWindow.remainingSeconds, 20);
    assert.strictEqual(midWindow.expiresAtUnix, 1_700_000_040);

    // Exact 30s boundary (1_700_000_010 % 30 === 0) -> full 30s remaining
    const exactStep = getTOTPWindowInfo(1_700_000_010_000);
    assert.strictEqual(exactStep.remainingSeconds, 30);
    assert.strictEqual(exactStep.expiresAtUnix, 1_700_000_040);
  });

  test('generateTOTPCodeWithExpiry returns code plus window metadata', () => {
    const account = {
      id: 'totp-1',
      ownerDiscordUserId: 'user-1',
      accountName: 'Test',
      secret: 'JBSWY3DPEHPK3PXP',
      version: '1',
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const result = generateTOTPCodeWithExpiry(account, 1_700_000_020_000);
    assert.strictEqual(result.code, generateTOTPCode(account));
    assert.match(result.code, /^\d{6}$/);
    assert.strictEqual(result.remainingSeconds, 20);
    assert.strictEqual(result.expiresAtUnix, 1_700_000_040);
  });
});

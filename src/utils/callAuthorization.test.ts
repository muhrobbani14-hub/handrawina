import test from 'node:test';
import assert from 'node:assert/strict';
import { hasVerifiedCallIdentity } from './callAuthorization';

test('call authorization matches verified Google and phone account claims', () => {
  assert.equal(hasVerifiedCallIdentity({ email_verified: true }), true);
  assert.equal(
    hasVerifiedCallIdentity({ email: '6281234567890@phone.handrawina.app' }),
    true
  );
  assert.equal(hasVerifiedCallIdentity({ phone_number: '+6281234567890' }), true);
  assert.equal(
    hasVerifiedCallIdentity({
      email: 'user@example.com',
      email_verified: false,
      phone_number: '+123',
    }),
    false
  );
});

export function hasVerifiedCallIdentity(claims: Record<string, unknown>): boolean {
  const email = claims.email;
  const isPhoneAccount =
    typeof email === 'string' && /^[0-9]{8,15}@phone\.handrawina\.app$/.test(email);
  const hasVerifiedPhone =
    typeof claims.phone_number === 'string' && claims.phone_number.length >= 8;

  return claims.email_verified === true || isPhoneAccount || hasVerifiedPhone;
}

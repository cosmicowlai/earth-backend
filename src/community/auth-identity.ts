import { BadRequestException } from '@nestjs/common';
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from 'node:crypto';

export const phoneEmailDomain = '@phone.earth.invalid';

export function smsCountries(value = process.env.AUTH_SMS_COUNTRIES) {
  const fallback = process.env.NODE_ENV === 'production' ? 'IN' : 'IN,US,GB';
  return [
    ...new Set(
      (value || fallback).split(',').map((item) => item.trim().toUpperCase()),
    ),
  ];
}

export type ContactInput = { email?: string; phone?: string };

export function authIdentity({ email, phone }: ContactInput) {
  if (Boolean(email) === Boolean(phone))
    throw new BadRequestException(
      'Enter either an email address or a mobile number.',
    );
  if (email) {
    const address = email.toLowerCase();
    if (
      address.endsWith(phoneEmailDomain) ||
      address.endsWith('@deleted.invalid') ||
      (process.env.NODE_ENV === 'production' &&
        address.endsWith('@demo.earth.test'))
    )
      throw new BadRequestException('Enter a valid email address.');
    return { email: address, destination: address, channel: 'email' as const };
  }
  const number = parsePhoneNumberFromString(phone!, { extract: false });
  const type = number?.getType();
  if (
    !number?.country ||
    !smsCountries().includes(number.country) ||
    !number.isValid() ||
    (type !== 'MOBILE' && type !== 'FIXED_LINE_OR_MOBILE') ||
    number.number !== phone
  )
    throw new BadRequestException(
      'Enter a valid mobile number from a supported country.',
    );
  const alias = createHmac('sha256', phoneSecret())
    .update(number.number)
    .digest('hex');
  return {
    email: alias + phoneEmailDomain,
    destination: number.number,
    channel: 'sms' as const,
  };
}

export type AuthIdentity = ReturnType<typeof authIdentity>;

function phoneSecret() {
  const secret =
    process.env.AUTH_PHONE_IDENTITY_SECRET || 'earth-local-phone-identity';
  if (process.env.NODE_ENV === 'production' && secret.length < 32)
    throw new Error(
      'AUTH_PHONE_IDENTITY_SECRET must contain at least 32 characters.',
    );
  return secret;
}

function phoneDetailsKey() {
  return createHmac('sha256', phoneSecret())
    .update('earth-phone-details-v1')
    .digest();
}

export function sealPhone(identity: AuthIdentity) {
  if (identity.channel === 'email') return null;
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', phoneDetailsKey(), nonce);
  cipher.setAAD(Buffer.from(identity.email));
  const data = Buffer.concat([
    cipher.update(identity.destination, 'utf8'),
    cipher.final(),
  ]);
  return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString(
    'base64url',
  );
}

export function openPhone(email: string, details: string) {
  try {
    const data = Buffer.from(details, 'base64url');
    const cipher = createDecipheriv(
      'aes-256-gcm',
      phoneDetailsKey(),
      data.subarray(0, 12),
    );
    cipher.setAAD(Buffer.from(email));
    cipher.setAuthTag(data.subarray(12, 28));
    return Buffer.concat([
      cipher.update(data.subarray(28)),
      cipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}

import { Logger } from '@nestjs/common';
import type { AuthIdentity } from './auth-identity';

export const codePurposes = [
  'signup',
  'login',
  'recovery',
  'account',
  'link',
] as const;
export type CodePurpose = (typeof codePurposes)[number];
const subjects: Record<CodePurpose, string> = {
  signup: 'Verify your Earth account',
  login: 'Your Earth sign-in code',
  recovery: 'Reset your Earth password',
  account: 'Confirm changes to your Earth account',
  link: 'Verify a new contact for Earth',
};
const logger = new Logger('AuthDelivery');

export async function deliverCode(
  identity: AuthIdentity,
  purpose: CodePurpose,
  code: string,
  requestId?: string,
) {
  const email = identity.channel === 'email';
  const provider = email ? 'brevo' : 'msg91';
  let status: number | undefined;
  try {
    const response = await fetch(
      email
        ? 'https://api.brevo.com/v3/smtp/email'
        : 'https://control.msg91.com/api/v5/flow',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...(email
            ? { 'api-key': process.env.BREVO_API_KEY! }
            : { authkey: process.env.MSG91_AUTH_KEY! }),
        },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        body: JSON.stringify(
          email
            ? {
                sender: { email: process.env.AUTH_FROM_EMAIL, name: 'Earth' },
                to: [{ email: identity.destination }],
                subject: subjects[purpose],
                textContent: `Your verification code is ${code}. It expires in five minutes. Keep it private. If you did not request this code, you can ignore this message.`,
              }
            : {
                template_id: process.env.MSG91_AUTH_TEMPLATE_ID,
                recipients: [
                  { mobiles: identity.destination.slice(1), VAR1: code },
                ],
              },
        ),
      },
    );
    status = response.status;
    let accepted = false;
    if (response.ok && !email) {
      const payload = (await response.json()) as { type?: string } | null;
      accepted = payload?.type === 'success';
    } else {
      await response.body?.cancel();
      accepted = response.ok;
    }
    const event = {
      event: 'auth.delivery',
      requestId,
      provider,
      purpose,
      status,
      accepted,
    };
    if (accepted) logger.log(event);
    else logger.warn(event);
  } catch {
    logger.warn({
      event: 'auth.delivery',
      requestId,
      provider,
      purpose,
      status,
      accepted: false,
    });
  }
}

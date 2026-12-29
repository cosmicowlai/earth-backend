import { communityRulesVersion } from '../src/community/community-rules';
import type { Agent } from 'supertest';
import { developmentCode } from '../src/community/auth-codes';
import type { CodePurpose } from '../src/community/auth-delivery';
import type { ContactInput } from '../src/community/auth-identity';

export async function codeProof(
  agent: Agent,
  contact: ContactInput,
  purpose: CodePurpose = 'signup',
) {
  const result = await agent
    .post('/api/auth/code')
    .set('X-Earth-Client', 'web')
    .send({ ...contact, purpose })
    .expect(202);
  return {
    ...contact,
    challengeId: result.body.challengeId as string,
    code: developmentCode,
  };
}

export function registerAccount<T extends ContactInput>(
  agent: Agent,
  details: T,
  headers: Record<string, string> = {},
) {
  return {
    async expect(status: number) {
      const proof = await codeProof(
        agent,
        details.email ? { email: details.email } : { phone: details.phone },
      );
      return registerWithProof(agent, { ...details, ...proof }, headers).expect(
        status,
      );
    },
  };
}

export function verifySignupProof(agent: Agent, proof: object) {
  return agent
    .post('/api/auth/signup/verify')
    .set('X-Earth-Client', 'web')
    .send(proof);
}

export function registerWithProof(
  agent: Agent,
  details: ContactInput & {
    challengeId?: string;
    code?: string;
    signupToken?: string;
  } & Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  return {
    async expect(status: number) {
      const { email, phone, challengeId, code, signupToken, ...profile } =
        details;
      const verified = signupToken
        ? null
        : await verifySignupProof(agent, { email, phone, challengeId, code });
      if (verified && verified.status !== 201) {
        if (verified.status !== status)
          throw new Error(
            `Expected ${status}, received ${verified.status}: ${JSON.stringify(verified.body)}`,
          );
        return verified;
      }
      return agent
        .post('/api/auth/register')
        .set('X-Earth-Client', 'web')
        .set(headers)
        .send({
          age: 25,
          rulesVersion: communityRulesVersion,
          gender: 'undisclosed',
          ...profile,
          signupToken: signupToken ?? verified?.body.signupToken,
        })
        .expect(status);
    },
  };
}

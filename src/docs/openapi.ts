import { RequestMethod } from '@nestjs/common';
import {
  HTTP_CODE_METADATA,
  METHOD_METADATA,
  PATH_METADATA,
  ROUTE_ARGS_METADATA,
} from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { requestDtoType } from '../community/dto';
import { CommunityController } from '../community/community.controller';
import { HealthController } from '../health/health.controller';
import { photoFileLimit } from '../request-limits';
import { dtoSchema, type Dto, type Schema } from './dto-schema';
import { bodyExamples, exampleId, queryExamples } from './examples';

type Parameter = {
  name: string;
  in: 'query' | 'path';
  required?: boolean;
  description?: string;
  schema: Schema;
  example?: unknown;
  style?: 'form';
  explode?: boolean;
};
type Media = {
  schema: Schema | { $ref: string };
  examples?: Record<string, { summary: string; value: object }>;
};
type Response = { description: string; content?: Record<string, Media> };
type Operation = {
  tags: string[];
  operationId: string;
  summary: string;
  description?: string;
  parameters?: Parameter[];
  requestBody?: { required: boolean; content: Record<string, Media> };
  responses: Record<string, Response>;
  security?: Record<string, string[]>[];
};
type Path = Record<string, Operation>;
type RouteArgument = {
  index: number;
  data?: string;
  pipes?: { [requestDtoType]?: Dto }[];
};
type ParameterMetadata = Record<string, RouteArgument>;

const integrationTag = 'Integration playground';
const integrationDescription =
  'Search GeoNames cities and resolve coordinates using Earth’s local geographic datasets. ' +
  'Use the SMS and email OTP examples to exercise the normal account flows with your own test data. ' +
  'Development uses code 123456 unless live delivery is enabled for that channel with AUTH_TEST_DELIVERY. ' +
  'Live sends use Brevo for email and MSG91 for SMS through the standard rate-limited OTP routes. ' +
  'Provider credentials stay on the backend. Copy returned IDs or tokens into the next request.';

const publicOperations = new Set([
  'getHealth',
  'messagingConfig',
  'profile',
  'completedTrips',
  'profileReviews',
  'googleConfig',
  'authConfig',
  'requestCode',
  'verifySignup',
  'register',
  'login',
  'loginWithCode',
  'recover',
  'me',
  'logout',
  'searchCities',
  'locationCityLists',
  'resolveDeviceLocation',
  'quickieList',
  'quickieDetail',
  'quickieMembers',
  'list',
  'nearby',
  'detail',
  'members',
  'media',
]);
const integrations = new Set([
  'googleConfig',
  'authConfig',
  'requestCode',
  'verifySignup',
  'register',
  'loginWithCode',
  'recover',
  'accountCode',
  'verifyAccount',
  'linkContact',
  'searchCities',
  'locationCityLists',
  'resolveDeviceLocation',
  'googleSignIn',
  'googleCallback',
]);

const summaries: Record<string, string> = {
  accountCode: 'Request an email or SMS code for account changes',
  requestCode: 'Request an email or SMS OTP',
  searchCities: 'Search for a city by name',
  resolveDeviceLocation: 'Resolve a city from latitude and longitude',
  locationCityLists: 'Get curated city lists',
  list: 'List and filter trips',
  nearby: 'Find nearby trips',
  detail: 'Get trip details',
  members: 'List trip members',
  create: 'Publish a trip',
  media: 'Download an uploaded image',
  getHealth: 'Check API liveness',
};
const descriptions: Record<string, string> = {
  requestCode:
    'Choose exactly one email or E.164 phone number. Use signup for a new contact or login/recovery for an existing account. A challenge ID can also be returned for ineligible sends.',
  accountCode:
    'Requires a signed-in session. Use account to verify a current contact. Use link with the accountToken from verification to send a code to a new contact.',
  verifySignup:
    'Use the same contact and challenge ID as the signup request. Returns a signupToken.',
  register:
    'Use the signupToken from verification. Coordinates are optional and must be supplied as a pair.',
  loginWithCode: 'Use the same contact and challenge ID as the login request.',
  recover:
    'Use a recovery challenge and the code for the same contact to set a new password.',
  verifyAccount:
    'Verify a code issued for the account purpose and copy the returned accountToken.',
  linkContact:
    'Verify the link challenge using the new contact and the accountToken.',
  resolveDeviceLocation:
    'Requires both coordinates. Returns the nearest eligible city and country metadata from local geographic datasets.',
  location:
    'Provide a city or coordinates. When using coordinates, supply latitude and longitude together.',
  noticeRecipients:
    'Read the recipients and group members before composing a plan-management notice.',
  managePlan:
    'Supply traveler when removing a traveler. Include the group notice when required by the operation.',
  reviewVerification:
    'Requires a verification reviewer. Provide a reason of 10–2,000 characters for rejection.',
  changeMessage:
    'Use react with an emoji to set a reaction or with null to clear it.',
  teamEarthConversation:
    'Read-only verification announcements for the signed-in account.',
  contact:
    'Use the client’s encrypted message envelope when messaging encryption is enabled.',
  send: 'Use an encrypted message envelope when encryption is enabled, and use the source thread for replies.',
  sendGroup:
    'Use an encrypted envelope and recipient keys for all current members when encryption is enabled.',
};

function primaryTag(path: string) {
  const [segment] = path.slice(1).split('/');
  if (segment === 'auth') return 'Authentication';
  if (segment === 'location') return 'Location';
  if (segment === 'profiles') return 'Profiles';
  if (segment === 'settings') return 'Settings';
  if (segment === 'trips' || segment === 'requests') return 'Trips';
  if (segment === 'quickies' || segment === 'activity-requests')
    return 'Quickies';
  if (segment === 'verification-requests') return 'Verifications';
  if (segment === 'media' || segment === 'photos') return 'Media';
  if (segment === 'plans' || segment === '{plans}') return 'Plans';
  if (segment === 'health') return 'Health';
  return 'Messages';
}

function words(name: string) {
  const text = name.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function examples(values: Record<string, object>) {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      { summary: words(name), value },
    ]),
  );
}

function pathParameter(name: string): Parameter {
  let schema: Schema = { type: 'string' };
  let example: unknown;
  switch (name) {
    case 'id':
      schema = { type: 'string', format: 'uuid' };
      example = exampleId;
      break;
    case 'messageId':
      schema = { type: 'integer' };
      example = 1;
      break;
    case 'plans':
      schema.enum = ['trips', 'quickies'];
      example = 'trips';
      break;
    case 'action':
      schema.enum = ['cancel', 'leave', 'remove'];
      example = 'leave';
      break;
    case 'decision':
      schema.enum = ['accepted', 'rejected'];
      example = 'accepted';
      break;
  }
  return { name, in: 'path', required: true, schema, example };
}

function queryDto(dto: Dto): Parameter[] {
  const schema = dtoSchema(dto);
  return Object.entries(schema.properties ?? {}).map(([name, field]) => {
    return {
      name,
      in: 'query',
      required: schema.required?.includes(name) ?? false,
      schema: { ...field, nullable: undefined },
      example: queryExamples[dto.name]?.[name],
      ...(field.type === 'array' && { style: 'form', explode: false }),
    };
  });
}

function namedQuery(name: string): Parameter {
  return {
    name,
    in: 'query',
    schema:
      name === 'traveler'
        ? { type: 'string', format: 'uuid' }
        : { type: 'string', enum: ['true', 'false'] },
    description:
      name === 'traveler'
        ? 'Traveler ID for the remove action.'
        : 'Set true to combine conversations with the same traveler.',
  };
}

function routeOperations() {
  const paths: Record<string, Path> = {};
  const schemas: Record<string, Schema> = {};
  for (const controller of [CommunityController, HealthController]) {
    const prefix = Reflect.getMetadata(PATH_METADATA, controller) as string;
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      const handler =
        controller.prototype[name as keyof typeof controller.prototype];
      if (typeof handler !== 'function') continue;
      const route = Reflect.getMetadata(PATH_METADATA, handler) as
        string | undefined;
      const method = Reflect.getMetadata(METHOD_METADATA, handler) as
        RequestMethod | undefined;
      if (route === undefined || method === undefined) continue;
      const verb = RequestMethod[method].toLowerCase();
      const path =
        '/' +
        [prefix, route]
          .map((part) => part.replace(/^\/|\/$/g, ''))
          .filter(Boolean)
          .join('/')
          .replace(/:(\w+)/g, '{$1}');
      const args = (Reflect.getMetadata(
        ROUTE_ARGS_METADATA,
        controller,
        name,
      ) ?? {}) as ParameterMetadata;
      const types = (Reflect.getMetadata(
        'design:paramtypes',
        controller.prototype,
        name,
      ) ?? []) as Dto[];
      const parameterDto = ({ index, pipes }: RouteArgument) => {
        const dto =
          pipes?.find((pipe) => pipe[requestDtoType])?.[requestDtoType] ??
          types[index];
        if (!dto) throw new Error(`Missing request DTO for ${name}`);
        return dto;
      };
      const parameters: Parameter[] = [];
      let requestBody: Operation['requestBody'];

      for (const [key, arg] of Object.entries(args)) {
        switch (Number(key.split(':')[0])) {
          case RouteParamtypes.PARAM:
            if (arg.data) parameters.push(pathParameter(arg.data));
            break;
          case RouteParamtypes.QUERY:
            parameters.push(
              ...(arg.data
                ? [namedQuery(arg.data)]
                : queryDto(parameterDto(arg))),
            );
            break;
          case RouteParamtypes.BODY: {
            const dto = parameterDto(arg);
            const schema = dtoSchema(dto);
            const schemaName =
              name === 'resolveDeviceLocation' ? 'CoordinateLookup' : dto.name;
            if (name === 'resolveDeviceLocation')
              schema.required = ['latitude', 'longitude'];
            schemas[schemaName] = schema;
            const saved = bodyExamples[dto.name];
            requestBody = {
              required: true,
              content: {
                'application/json': {
                  schema: { $ref: `#/components/schemas/${schemaName}` },
                  ...(saved && { examples: examples(saved) }),
                },
              },
            };
            break;
          }
          case RouteParamtypes.FILE:
            requestBody = {
              required: true,
              content: {
                'multipart/form-data': {
                  schema: {
                    type: 'object',
                    required: ['photo'],
                    properties: {
                      photo: {
                        type: 'string',
                        format: 'binary',
                        description: `Upload one photo (maximum ${photoFileLimit / 1048576} MiB).`,
                      },
                    },
                  },
                },
              },
            };
        }
      }

      const success =
        (Reflect.getMetadata(HTTP_CODE_METADATA, handler) as
          number | undefined) ?? (verb === 'post' ? 201 : 200);
      const media =
        name === 'media'
          ? 'image/webp'
          : name === 'verificationPhoto'
            ? 'image/jpeg'
            : undefined;
      const secured = !publicOperations.has(name);
      const description = [
        descriptions[name],
        parameters.some(({ name }) => name === 'id')
          ? 'Replace the sample UUID with the ID for the resource you want to test.'
          : undefined,
      ]
        .filter(Boolean)
        .join(' ');
      (paths[path] ??= {})[verb] = {
        tags: [
          primaryTag(path),
          ...(integrations.has(name) ? [integrationTag] : []),
        ],
        operationId: name,
        summary: summaries[name] ?? words(name),
        ...(description && { description }),
        ...(parameters.length ? { parameters } : {}),
        ...(requestBody ? { requestBody } : {}),
        ...(secured ? { security: [{ session: [] }] } : {}),
        responses: {
          [success]: {
            description:
              success === 202
                ? 'Accepted for processing'
                : 'Successful response',
            content: media
              ? { [media]: { schema: { type: 'string', format: 'binary' } } }
              : { 'application/json': { schema: {} } },
          },
          '400': { description: 'Invalid request' },
          ...(secured && { '401': { description: 'Sign in first' } }),
          '403': { description: 'Action forbidden' },
          '404': { description: 'Resource unavailable' },
          '429': { description: 'Rate limit exceeded' },
        },
      };
    }
  }
  return { paths, schemas };
}

function googleRoutes(origin: string): Record<string, Path> {
  return {
    '/auth/sign-in/social': {
      post: {
        tags: ['Authentication', integrationTag],
        operationId: 'googleSignIn',
        summary: 'Start Google sign-in',
        description:
          'Requires configured Google OAuth credentials. Open the returned URL to continue the browser flow.',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['provider'],
                properties: {
                  provider: { type: 'string', enum: ['google'] },
                  callbackURL: { type: 'string', format: 'uri' },
                  errorCallbackURL: { type: 'string', format: 'uri' },
                  newUserCallbackURL: { type: 'string', format: 'uri' },
                  disableRedirect: { type: 'boolean' },
                  scopes: { type: 'array', items: { type: 'string' } },
                  requestSignUp: { type: 'boolean' },
                  loginHint: { type: 'string' },
                  additionalParams: {
                    type: 'object',
                    description:
                      'Extra authorization parameters. Reserved OAuth fields are rejected.',
                    additionalProperties: true,
                  },
                  idToken: {
                    type: 'object',
                    required: ['token'],
                    properties: {
                      token: { type: 'string' },
                      nonce: { type: 'string' },
                      accessToken: { type: 'string' },
                      refreshToken: { type: 'string' },
                      expiresAt: { type: 'number' },
                    },
                  },
                  additionalData: {
                    type: 'object',
                    properties: {
                      signupLocation: {
                        type: 'object',
                        required: ['latitude', 'longitude'],
                        properties: {
                          latitude: {
                            type: 'number',
                            minimum: -90,
                            maximum: 90,
                          },
                          longitude: {
                            type: 'number',
                            minimum: -180,
                            maximum: 180,
                          },
                        },
                      },
                    },
                  },
                },
              },
              examples: examples({
                browserSignIn: {
                  provider: 'google',
                  callbackURL: origin,
                  errorCallbackURL: origin + '/?google_auth=failed',
                },
              }),
            },
          },
        },
        responses: {
          '200': { description: 'Sign-in URL and redirect indicator' },
          '400': { description: 'Invalid OAuth request' },
        },
      },
    },
    '/auth/callback/google': {
      get: {
        tags: ['Authentication', integrationTag],
        operationId: 'googleCallback',
        summary: 'Complete Google OAuth',
        description:
          'Google redirects the browser here after sign-in. Uses the authorization code and state from that flow.',
        parameters: [
          'code',
          'state',
          'error',
          'error_description',
          'device_id',
          'user',
          'iss',
        ].map((name) => ({
          name,
          in: 'query',
          schema: { type: 'string' },
        })),
        responses: {
          '302': { description: 'Redirect to the application' },
          '400': { description: 'Invalid OAuth callback' },
        },
      },
    },
  };
}

export function buildOpenApi(origin: string, integrationOnly = false) {
  const { paths, schemas } = routeOperations();
  Object.assign(paths, googleRoutes(origin));
  const selected = integrationOnly
    ? Object.fromEntries(
        Object.entries(paths).flatMap(([path, operations]) => {
          const matching = Object.entries(operations)
            .filter(([, operation]) => operation.tags.includes(integrationTag))
            .map(([verb, operation]) => [
              verb,
              { ...operation, tags: [integrationTag] },
            ]);
          return matching.length ? [[path, Object.fromEntries(matching)]] : [];
        }),
      )
    : paths;
  return {
    openapi: '3.0.3',
    info: {
      title: integrationOnly ? 'Earth integration playground' : 'Earth API',
      version: '1.0.0',
      description: [
        `Open Swagger through the configured frontend origin (${origin}/api/docs) to run write requests and reuse the browser’s session cookie. Sign in with **POST /auth/login** or in the web app.`,
        'Saved examples are editable. Replace sample resource IDs with IDs returned by this instance, and use disposable accounts for writes.',
        'Messaging examples marked as local plaintext require MESSAGING_E2EE=false. Use real client-generated encrypted envelopes otherwise.',
        integrationOnly
          ? integrationDescription
          : '[Open the integration playground](/api/docs/integrations) for location searches, verification codes, and Google OAuth.',
      ].join('\n\n'),
    },
    servers: [{ url: '/api' }],
    tags: [{ name: integrationTag, description: integrationDescription }],
    paths: selected,
    components: {
      schemas,
      securitySchemes: {
        session: {
          type: 'apiKey',
          in: 'cookie',
          name: 'earth.session_token',
          description:
            'The browser sends the session cookie from Earth’s sign-in flow. Use the web app or the login operation to establish a session.',
        },
      },
    },
  };
}

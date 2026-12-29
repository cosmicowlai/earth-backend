import { getMetadataStorage } from 'class-validator';

export type Schema = {
  type?: string;
  format?: string;
  nullable?: boolean;
  description?: string;
  pattern?: string;
  enum?: unknown[];
  items?: Schema;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: boolean | Schema;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  multipleOf?: number;
  default?: unknown;
  oneOf?: Schema[];
  not?: Schema;
};

export type Dto = new () => object;
const metadata = getMetadataStorage();

function scalar(
  schema: Schema,
  name: string | undefined,
  constraints: unknown[] = [],
) {
  const [first, second] = constraints;
  switch (name) {
    case 'isString':
      schema.type = 'string';
      break;
    case 'isBoolean':
      schema.type = 'boolean';
      break;
    case 'isInt':
      schema.type = 'integer';
      break;
    case 'isNumber': {
      schema.type = 'number';
      const decimals = (first as { maxDecimalPlaces?: number } | undefined)
        ?.maxDecimalPlaces;
      if (decimals !== undefined) schema.multipleOf = 10 ** -decimals;
      break;
    }
    case 'isObject':
      schema.type = 'object';
      break;
    case 'isEmail':
      Object.assign(schema, { type: 'string', format: 'email' });
      break;
    case 'isUuid':
      Object.assign(schema, { type: 'string', format: 'uuid' });
      break;
    case 'matches':
      if (first instanceof RegExp) {
        schema.type = 'string';
        schema.pattern = first.source;
        if (first.source === String.raw`^\d{4}-\d{2}-\d{2}$`)
          schema.format = 'date';
      }
      break;
    case 'isIn':
      schema.enum = [...(first as Iterable<unknown>)];
      schema.type ??= 'string';
      break;
    case 'isLength':
      schema.minLength = first as number;
      schema.maxLength = second as number;
      break;
    case 'maxLength':
      schema.maxLength = first as number;
      break;
    case 'min':
      schema.minimum = first as number;
      break;
    case 'max':
      schema.maximum = first as number;
      break;
  }
}

const contactChoice = [
  { required: ['email'], not: { required: ['phone'] } },
  { required: ['phone'], not: { required: ['email'] } },
];
const contactSchema: Schema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    email: { type: 'string', format: 'email', maxLength: 254 },
    phone: { type: 'string', pattern: String.raw`^\+[1-9]\d{7,14}$` },
  },
  oneOf: contactChoice,
};

export function dtoSchema(dto: Dto): Schema {
  const rules = metadata.groupByPropertyName(
    metadata.getTargetValidationMetadatas(dto, '', false, false),
  );
  const defaults = new dto() as Record<string, unknown>;
  const properties: Record<string, Schema> = {};
  const required: string[] = [];
  for (const [field, validators] of Object.entries(rules)) {
    const isArray = validators.some(({ name }) => name === 'isArray');
    const optional = validators.some(({ name }) => name === 'isOptional');
    const schema: Schema = {};
    const value: Schema = {};
    for (const { name, constraints, each } of validators) {
      if (name === 'arrayMinSize') schema.minItems = constraints[0];
      else if (name === 'arrayMaxSize') schema.maxItems = constraints[0];
      else if (name === 'arrayUnique') schema.uniqueItems = true;
      else scalar(each && isArray ? value : schema, name, constraints);
    }
    if (isArray) {
      schema.type = 'array';
      schema.items = { type: 'string', ...value };
    }
    schema.type ??= 'string';
    if (optional) schema.nullable = true;
    if (defaults[field] !== undefined) schema.default = defaults[field];
    if (!optional && defaults[field] === undefined) required.push(field);
    properties[field] = schema;
  }
  if (dto.name === 'AccountCodeDto') {
    properties.target = { ...contactSchema, nullable: true };
    properties.accountToken = {
      ...properties.accountToken,
      description:
        'Required for the link purpose. Use the token returned by account verification.',
    };
  }
  if (dto.name === 'PlanReasonDto')
    properties.group = {
      type: 'object',
      nullable: true,
      required: ['text', 'keys'],
      properties: {
        text: { type: 'string' },
        keys: { type: 'object', additionalProperties: true },
      },
    };
  if (dto.name === 'VerificationDecisionDto')
    properties.reason = {
      ...properties.reason,
      description: 'Required when the decision is rejected.',
    };
  return {
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length && { required }),
    ...(properties.email && properties.phone && { oneOf: contactChoice }),
  };
}

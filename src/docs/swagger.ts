import type { INestApplication } from '@nestjs/common';
import { buildOpenApi } from './openapi';

type SwaggerResponse = {
  setHeader(name: string, value: string): void;
  type(contentType: string): SwaggerResponse;
  send(content: string): void;
  json(content: object): void;
  sendFile(path: string): void;
};

const root = '/api/docs';
const page = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Earth API · Swagger</title>
  <link rel="stylesheet" href="${root}/swagger-ui.css">
</head>
<body>
  <nav aria-label="API documentation">
    <a href="${root}">Earth API</a> · <a href="${root}/integrations">Integration playground</a>
  </nav>
  <div id="swagger-ui"></div>
  <script src="${root}/swagger-ui-bundle.js" defer></script>
  <script src="${root}/init.js" defer></script>
</body>
</html>`;

const initialize = `SwaggerUIBundle({
  url: window.location.pathname.replace(/\\/$/, '').endsWith('/integrations')
    ? '${root}/integrations/openapi.json'
    : '${root}/openapi.json',
  dom_id: '#swagger-ui',
  deepLinking: true,
  displayRequestDuration: true,
  docExpansion: 'list',
  validatorUrl: null,
  withCredentials: true,
  requestInterceptor: (request) => {
    if (new URL(request.url, window.location.href).origin === window.location.origin)
      request.headers['X-Earth-Client'] = 'web';
    return request;
  }
});`;

export function setupSwagger(app: INestApplication, origin: string) {
  const adapter = app.getHttpAdapter();
  const spec = buildOpenApi(origin);
  const integrations = buildOpenApi(origin, true);
  const html = (_request: unknown, response: SwaggerResponse) => {
    response.setHeader('Cache-Control', 'no-store');
    response.type('html').send(page);
  };
  adapter.get(root, html);
  adapter.get(`${root}/integrations`, html);
  adapter.get(
    `${root}/openapi.json`,
    (_request: unknown, response: SwaggerResponse) => {
      response.setHeader('Cache-Control', 'no-store');
      response.json(spec);
    },
  );
  adapter.get(
    `${root}/integrations/openapi.json`,
    (_request: unknown, response: SwaggerResponse) => {
      response.setHeader('Cache-Control', 'no-store');
      response.json(integrations);
    },
  );
  adapter.get(
    `${root}/init.js`,
    (_request: unknown, response: SwaggerResponse) => {
      response.type('application/javascript').send(initialize);
    },
  );
  for (const asset of ['swagger-ui.css', 'swagger-ui-bundle.js']) {
    const file = require.resolve(`swagger-ui-dist/${asset}`);
    adapter.get(
      `${root}/${asset}`,
      (_request: unknown, response: SwaggerResponse) => {
        response.sendFile(file);
      },
    );
  }
}

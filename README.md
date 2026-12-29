# Earth

Use Node 24 and npm 11. Run `npm ci` in each fresh clone.
For a fresh backend copy .env.example to .env and configure it.

Keep earth-backend and earth-frontend side by side. Run `npm run dev:all`
from earth-frontend to start both. Open http://localhost:5173 once Vite is ready.
Alternatively run `npm run dev` in each project separately.
Vite forwards /api to http://127.0.0.1:3000. If changing PORT, set
API_PROXY_TARGET in the frontend shell to match.

Run `npm run build` and `npm test` in either project.
Run `npm run test:e2e` in earth-backend with both projects installed and Playwright Chromium available.

When updating city-catalog.json, display-city.ts or policy-version.ts, synchronize
backend src/community with frontend src/features/community. Backend seeds and
tests use local images/ copied from the frontend public/images/ directory.

## Apple and Google login

Copy missing settings from .env.example into the ignored .env file. Empty settings leave the corresponding provider unavailable. Restart the server after changes.

- Set BETTER_AUTH_URL and FRONTEND_ORIGIN to the public web origin serving the frontend and proxying /api. Configure BETTER_AUTH_SECRET for the deployment.
- For Apple web login, use the Services ID as APPLE_CLIENT_ID and its signed client secret JWT as APPLE_CLIENT_SECRET. Register https://<host>/api/auth/callback/apple as a return URL on the Services ID. Use public HTTPS for testing. Renew the JWT before expiration. Keep the signing key outside the repo and clients. See [Apple setup in Better Auth](https://better-auth.com/docs/authentication/apple).
- For Google web login, set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET from the web OAuth client. Register https://<host>/api/auth/callback/google as its redirect URI.
- For iOS, set APPLE_APP_BUNDLE_IDENTIFIER to the signed app's bundle ID and GOOGLE_IOS_CLIENT_ID to the iOS OAuth client ID. Mirror these public identifiers in the app's Local.xcconfig. Associate the Apple Services ID with the app's primary App ID.

Check /api/auth/social/config for web and iOS availability. Test registration with rules consent, returning login and cancellation on each platform. Native sign-in uses a fresh challenge from /api/auth/social/challenge and sends the identity token to /api/auth/social/ios.

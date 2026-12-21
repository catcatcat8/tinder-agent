/**
 * ChatGPT sign-in for tinder-agent.
 *   npm run auth:openai -- login [--port 1455]
 *   npm run auth:openai -- status | refresh | logout
 * Never prints tokens.
 */
import { login, loadCredentials, refresh, logout, OAuthError } from "../src/auth/openai-oauth.ts";

const [cmd = "status", ...rest] = process.argv.slice(2);
const portArg = rest.indexOf("--port");
const port = portArg >= 0 ? Number(rest[portArg + 1]) : undefined;

function describe(c: { email?: string; client_id: string; scopes: string[]; expires_at: number; saved_at: string }) {
  const mins = Math.round((c.expires_at - Date.now()) / 60_000);
  console.log(`  account:   ${c.email ?? "(no email claim)"}`);
  console.log(`  client_id: ${c.client_id}`);
  console.log(`  scopes:    ${c.scopes.join(" ")}`);
  console.log(`  access token ${mins > 0 ? `valid for ~${mins} min` : "expired (will refresh on next use)"}`);
  console.log(`  saved_at:  ${c.saved_at}`);
}

try {
  switch (cmd) {
    case "login": {
      const creds = await login({
        port,
        onAuthorizeUrl: (url) => {
          console.log("\nOpen this URL in your browser and sign in to ChatGPT:\n");
          console.log(url);
          console.log("\nWaiting for the callback on 127.0.0.1 ...");
        },
      });
      console.log("\nSigned in.");
      describe(creds);
      break;
    }
    case "status": {
      const c = await loadCredentials();
      if (!c) console.log("Not signed in. Run: npm run auth:openai -- login");
      else describe(c);
      break;
    }
    case "refresh": {
      describe(await refresh());
      break;
    }
    case "logout": {
      const { revoked } = await logout();
      console.log(revoked ? "Refresh token revoked, local tokens deleted." : "Local tokens deleted (revocation not confirmed).");
      break;
    }
    default:
      console.error(`Unknown command: ${cmd}. Use login | status | refresh | logout`);
      process.exitCode = 2;
  }
} catch (e) {
  if (e instanceof OAuthError) {
    console.error(`\n${e.message}`);
    if (e.needsReauth) console.error("Refresh token is no longer valid: run `npm run auth:openai -- login` again.");
    if (e.code === "invalid_client") console.error("invalid_client: configuration problem (client id / redirect).");
  } else {
    console.error(`\n${e instanceof Error ? e.message : String(e)}`);
  }
  process.exitCode = 1;
}

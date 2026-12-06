// Verifies an SSO access token against the Stalwart OIDC provider via its userinfo endpoint.

let cachedUserinfoEndpoint: { issuer: string; url: string } | null = null;

async function userinfoEndpoint(issuer: string): Promise<string> {
  if (cachedUserinfoEndpoint?.issuer === issuer) return cachedUserinfoEndpoint.url;
  const res = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`);
  if (!res.ok) throw new Error(`OIDC discovery failed: ${res.status}`);
  const doc = (await res.json()) as { userinfo_endpoint?: string };
  if (!doc.userinfo_endpoint) throw new Error("OIDC discovery: no userinfo_endpoint");
  cachedUserinfoEndpoint = { issuer, url: doc.userinfo_endpoint };
  return doc.userinfo_endpoint;
}

/** Returns the verified email, or null if the token is invalid or the email is not allowed. */
export async function verifySso(accessToken: string, issuer: string, allowedEmail: string): Promise<string | null> {
  const res = await fetch(await userinfoEndpoint(issuer), {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) return null;
  const info = (await res.json()) as { email?: string; email_verified?: boolean; preferred_username?: string };
  // Fall back to the username for providers (e.g. some Stalwart setups) that omit email from userinfo.
  const email = (info.email_verified === false ? undefined : info.email ?? info.preferred_username)?.toLowerCase();
  if (!email) return null;
  const allowed = allowedEmail.split(",").map((e) => e.trim().toLowerCase());
  return allowed.includes(email) ? email : null;
}

/**
 * Configuration that depends on the deployment.
 *
 * R2_PUBLIC_BASE_URL must be set to this instance's own bucket. There is no
 * fallback to another author's bucket: a missing value would otherwise publish
 * route links that the owner does not control.
 */

type PublicUrlEnv = { R2_PUBLIC_BASE_URL?: string };

/**
 * Public base URL of the R2 bucket, where route JSON files and radio recordings are served.
 */
export const getR2PublicBaseUrl = (env?: PublicUrlEnv) => {
  const configured = String(env?.R2_PUBLIC_BASE_URL || "").trim();
  return configured.replace(/\/+$/, "");
};

/** Hostname only, used when comparing the origin of a polyline. */
export const getR2PublicHostname = (env?: PublicUrlEnv) => {
  try {
    const base = getR2PublicBaseUrl(env);
    return base ? new URL(base).hostname : "";
  } catch {
    return "";
  }
};

export const isAllowedR2PublicUrl = (
  raw: unknown,
  env?: PublicUrlEnv,
) => {
  try {
    const url = new URL(String(raw || "").trim());
    const allowedHost = getR2PublicHostname(env);
    return (
      url.protocol === "https:" &&
      Boolean(allowedHost) &&
      url.hostname === allowedHost
    );
  } catch {
    return false;
  }
};

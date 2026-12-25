import { getCookie } from "hono/cookie";
import { verify } from "hono/jwt";

export type CaptainSession = {
  email: string;
};

const MIN_JWT_SECRET_LENGTH = 16;

export const getJwtSecret = (env: { JWT_SECRET?: string }) => {
  const secret = String(env?.JWT_SECRET || "").trim();
  return secret.length >= MIN_JWT_SECRET_LENGTH ? secret : "";
};

export const readCaptainSession = async (c: {
  env: { JWT_SECRET?: string };
  req: { raw: Request };
}): Promise<CaptainSession | null> => {
  const secret = getJwtSecret(c.env);
  if (!secret) return null;

  const token = getCookie(c as any, "gaspool_session");
  if (!token) return null;

  try {
    const payload = (await verify(token, secret, "HS256")) as {
      email?: string;
    };
    const email = String(payload?.email || "").trim();
    return email ? { email } : null;
  } catch {
    return null;
  }
};

export const captainDisplayName = (email: string) =>
  String(email || "captain")
    .split("@")[0]
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 32)
    .toUpperCase() || "CAPTAIN";

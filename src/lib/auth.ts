import { randomBytes, randomUUID, createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import { SignJWT, jwtVerify } from "jose";
import { one, query, withTransaction } from "./db";
import type { Diet } from "./config";
import { canonicalCity, cityCoords } from "./geo";
import { normalizeAllergens, normalizeDiet } from "./policy";

export const SESSION_COOKIE = "twiggy_session";
const SESSION_TTL = "7d";

/** Minimum length of a production AUTH_SECRET. */
export const MIN_AUTH_SECRET_LENGTH = 32;

const DEV_FALLBACK_SECRET = "dev-only-twiggy-secret-change-me-please-32";

/** Configuration error. Thrown when required env vars are missing or invalid. */
export class ConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigurationError";
  }
}

function secret(): Uint8Array {
  const configured = process.env.AUTH_SECRET;
  if (process.env.NODE_ENV === "production") {
    // Never fall back to the development secret in production.
    if (!configured) {
      throw new ConfigurationError(
        "AUTH_SECRET is not set. Set AUTH_SECRET to a random value of at least " +
          `${MIN_AUTH_SECRET_LENGTH} characters before starting in production.`,
      );
    }
    if (configured.length < MIN_AUTH_SECRET_LENGTH) {
      throw new ConfigurationError(
        `AUTH_SECRET is too short (${configured.length} characters). ` +
          `It must be at least ${MIN_AUTH_SECRET_LENGTH} characters in production.`,
      );
    }
    return new TextEncoder().encode(configured);
  }
  const s = configured || DEV_FALLBACK_SECRET;
  return new TextEncoder().encode(s.padEnd(MIN_AUTH_SECRET_LENGTH, "!"));
}

export type UserRow = {
  id: string;
  email: string;
  password_hash: string;
  name: string | null;
  diet: string;
  allergens: string[];
  city: string;
  address: string;
  lat: number | null;
  lng: number | null;
  budget: number;
  mcp_token: string;
  created_at: string;
};

export type User = {
  id: string;
  email: string;
  name: string | null;
  diet: Diet;
  allergens: string[];
  city: string;
  address: string;
  lat: number;
  lng: number;
  budget: number;
  mcpToken: string;
};

export function mapUser(row: UserRow): User {
  const cc = cityCoords(row.city);
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    diet: normalizeDiet(row.diet),
    allergens: normalizeAllergens(row.allergens),
    city: cc ? canonicalCity(row.city)! : row.city,
    address: row.address,
    lat: row.lat ?? cityCoords(row.city)?.lat ?? 12.9716,
    lng: row.lng ?? cityCoords(row.city)?.lng ?? 77.5946,
    budget: row.budget,
    mcpToken: row.mcp_token,
  };
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

export function newMcpToken(): string {
  return `twg_${randomBytes(24).toString("hex")}`;
}

export async function issueMcpToken(userId: string): Promise<string> {
  const token = newMcpToken();
  const tokenHash = sha256Hex(token);
  const tokenPrefix = token.slice(0, 12);
  await query("INSERT INTO mcp_tokens (token_hash, user_id, token_prefix) VALUES ($1,$2,$3)", [
    tokenHash,
    userId,
    tokenPrefix,
  ]);
  return token;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export type CreateUserInput = {
  email: string;
  passwordHash: string;
  name?: string | null;
  diet?: string;
  allergens?: string[];
  city?: string;
  address?: string;
  budget?: number;
};

type DbUserRow = {
  id: string;
  email: string;
  password_hash: string;
  name: string | null;
  created_at: string;
  diet: string | null;
  city: string | null;
  address: string | null;
  lat: number | null;
  lng: number | null;
  default_budget: string | number | null;
};

function toUserRow(row: DbUserRow, allergens: string[]): UserRow {
  return {
    id: row.id,
    email: row.email,
    password_hash: row.password_hash,
    name: row.name,
    diet: row.diet ?? "nonveg",
    allergens,
    city: row.city ?? "Bengaluru",
    address: row.address ?? "",
    lat: row.lat ?? null,
    lng: row.lng ?? null,
    budget: Number(row.default_budget ?? 500),
    mcp_token: "",
    created_at: row.created_at,
  };
}

async function loadAllergens(userId: string): Promise<string[]> {
  const rows = await query<{ allergen_code: string }>(
    "SELECT allergen_code FROM user_allergens WHERE user_id = $1",
    [userId],
  );
  return rows.map((r) => r.allergen_code);
}

export async function createUser(input: CreateUserInput): Promise<User> {
  const city = canonicalCity(input.city) ?? "Bengaluru";
  const cc = cityCoords(city)!;
  const id = newId("usr");
  const token = newMcpToken();
  const tokenHash = sha256Hex(token);
  const tokenPrefix = token.slice(0, 12);
  const address = input.address?.trim() || `12 MG Road, ${city}`;
  const diet = normalizeDiet(input.diet);
  const allergens = normalizeAllergens(input.allergens);
  const budget =
    typeof input.budget === "number" && Number.isFinite(input.budget)
      ? Math.max(0, Math.round(input.budget))
      : 500;

  const row = await withTransaction(async (client) => {
    await client.query(
      "INSERT INTO users (id, email, password_hash, name) VALUES ($1,$2,$3,$4)",
      [id, input.email.trim().toLowerCase(), input.passwordHash, input.name ?? null],
    );
    await client.query(
      "INSERT INTO user_profiles (user_id, diet, city, address, lat, lng, default_budget) VALUES ($1,$2::user_diet,$3,$4,$5,$6,$7)",
      [id, diet, city, address, cc.lat, cc.lng, budget],
    );
    for (const a of allergens) {
      await client.query("INSERT INTO user_allergens (user_id, allergen_code) VALUES ($1,$2)", [id, a]);
    }
    await client.query("INSERT INTO mcp_tokens (token_hash, user_id, token_prefix) VALUES ($1,$2,$3)", [
      tokenHash,
      id,
      tokenPrefix,
    ]);

    return {
      id,
      email: input.email.trim().toLowerCase(),
      password_hash: input.passwordHash,
      name: input.name ?? null,
      diet,
      allergens,
      city,
      address,
      lat: cc.lat,
      lng: cc.lng,
      budget,
      mcp_token: token,
      created_at: new Date().toISOString(),
    } as UserRow;
  });

  return mapUser(row);
}

export async function findUserByEmail(email: string): Promise<UserRow | null> {
  const row = await one<DbUserRow>(
    `SELECT u.id, u.email, u.password_hash, u.name, u.created_at,
            p.diet, p.city, p.address, p.lat, p.lng, p.default_budget
       FROM users u
       LEFT JOIN user_profiles p ON p.user_id = u.id
      WHERE u.email = $1`,
    [email.trim().toLowerCase()],
  );
  if (!row) return null;
  const allergens = await loadAllergens(row.id);
  return toUserRow(row, allergens);
}

export async function findUserById(id: string): Promise<User | null> {
  const row = await one<DbUserRow>(
    `SELECT u.id, u.email, u.password_hash, u.name, u.created_at,
            p.diet, p.city, p.address, p.lat, p.lng, p.default_budget
       FROM users u
       LEFT JOIN user_profiles p ON p.user_id = u.id
      WHERE u.id = $1`,
    [id],
  );
  if (!row) return null;
  const allergens = await loadAllergens(id);
  const userRow = toUserRow(row, allergens);
  return mapUser(userRow);
}

export async function findUserByToken(token: string): Promise<User | null> {
  if (!token) return null;
  const hash = sha256Hex(token);
  const tokenRow = await one<{ user_id: string; revoked_at: string | null }>(
    "SELECT user_id, revoked_at FROM mcp_tokens WHERE token_hash = $1",
    [hash],
  );
  if (!tokenRow || tokenRow.revoked_at) return null;
  await query("UPDATE mcp_tokens SET last_used_at = now() WHERE token_hash = $1", [hash]);
  return findUserById(tokenRow.user_id);
}

export async function createSessionToken(userId: string): Promise<string> {
  return new SignJWT({ sub: userId })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime(SESSION_TTL)
    .sign(secret());
}

export async function verifySessionToken(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, secret());
    return typeof payload.sub === "string" ? payload.sub : null;
  } catch (err) {
    // A bad configuration must fail loudly, not look like an anonymous request.
    if (err instanceof ConfigurationError) throw err;
    return null;
  }
}

function bearerToken(req: Request): string | null {
  const h = req.headers.get("authorization") || req.headers.get("Authorization");
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : null;
}

function cookieToken(req: Request): string | null {
  const cookie = req.headers.get("cookie");
  if (!cookie) return null;
  for (const part of cookie.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === SESSION_COOKIE) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

/** Authenticate a request via `Authorization: Bearer <mcp token>` or the session cookie. */
export async function getRequestUser(req: Request): Promise<User | null> {
  const token = bearerToken(req);
  if (token) {
    const user = await findUserByToken(token);
    if (user) return user;
    // A bearer token that doesn't match must not fall back to cookie auth.
    return null;
  }
  const session = cookieToken(req);
  if (!session) return null;
  const userId = await verifySessionToken(session);
  return userId ? findUserById(userId) : null;
}

export function sessionCookie(token: string): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 3600}${secure}`;
}

export function clearedSessionCookie(): string {
  return `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;
}

export async function updateUserProfile(
  userId: string,
  patch: {
    name?: string | null;
    diet?: string;
    allergens?: string[];
    city?: string;
    address?: string;
    budget?: number;
  },
): Promise<User> {
  const current = await findUserById(userId);
  if (!current) throw new Error("user not found");

  await withTransaction(async (client) => {
    if (patch.name !== undefined) {
      await client.query("UPDATE users SET name = $2 WHERE id = $1", [userId, patch.name]);
    }

    const city =
      patch.city !== undefined ? (canonicalCity(patch.city) ?? current.city) : current.city;
    const cc = cityCoords(city)!;
    const diet = patch.diet !== undefined ? normalizeDiet(patch.diet) : current.diet;
    const address = patch.address !== undefined ? patch.address : current.address;
    const budget =
      patch.budget !== undefined && Number.isFinite(patch.budget)
        ? Math.max(0, Math.round(patch.budget))
        : current.budget;

    await client.query(
      `UPDATE user_profiles
          SET diet = $2::user_diet, city = $3, address = $4, lat = $5, lng = $6, default_budget = $7
        WHERE user_id = $1`,
      [userId, diet, city, address, cc.lat, cc.lng, budget],
    );

    if (patch.allergens !== undefined) {
      await client.query("DELETE FROM user_allergens WHERE user_id = $1", [userId]);
      const allergens = normalizeAllergens(patch.allergens);
      for (const a of allergens) {
        await client.query("INSERT INTO user_allergens (user_id, allergen_code) VALUES ($1,$2)", [userId, a]);
      }
    }
  });

  const updated = await findUserById(userId);
  if (!updated) throw new Error("user not found");
  return updated;
}
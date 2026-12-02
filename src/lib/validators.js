import bcrypt from "bcryptjs";
import { z } from "zod";

const BCRYPT_COST = 12;
const COMMON = new Set([
  "1234567890", "0123456789", "password123", "password1234", "qwertyuiop",
  "admin12345", "iloveyou123", "1q2w3e4r5t", "bangladesh123",
]);

export const email = z.string().trim().toLowerCase().pipe(z.email().max(190));

// bcrypt only reads the first 72 bytes of a password.
export const newPassword = z
  .string()
  .min(10, "Password needs at least 10 characters")
  .refine((v) => Buffer.byteLength(v) <= 72, "Password is too long")
  .refine((v) => !COMMON.has(v.toLowerCase()) && new Set(v).size >= 4, "Password is too easy to guess");

export const personName = z.string().trim().min(2).max(100);

export const intId = z.coerce.number().int().positive().max(4294967295);

export const paging = {
  page: z.coerce.number().int().min(1).max(10000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};

export const hashPassword = (password) => bcrypt.hash(password, BCRYPT_COST);

// Compared against when the email is unknown, so response time does not reveal
// which emails are registered.
export const DUMMY_HASH = bcrypt.hashSync("not-a-real-password", BCRYPT_COST);

// Bangladeshi mobile number, stored without +88.
export const bdPhone = z
  .string()
  .transform((v) => v.replace(/[\s-]/g, "").replace(/^\+?88/, ""))
  .pipe(z.string().regex(/^01[3-9]\d{8}$/, "Invalid Bangladeshi mobile number"));

// Keyset paging: "give me the rows before this id".
export const keyset = {
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
};

export const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
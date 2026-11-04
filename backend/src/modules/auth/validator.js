import { z } from 'zod';
import { parsePhoneNumberWithError } from 'libphonenumber-js';

/**
 * Validates international E.164 phone numbers with leading '+' using libphonenumber-js.
 * Transforms valid input to canonical E.164 string format.
 */
export const phoneSchema = z
  .string({ required_error: 'Phone number is required' })
  .transform((val, ctx) => {
    if (typeof val !== 'string' || !val.trim().startsWith('+')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Phone number must be an international E.164 number with a leading +',
      });
      return z.NEVER;
    }
    try {
      const parsed = parsePhoneNumberWithError(val);
      if (!parsed.isValid() || !parsed.isPossible()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Invalid or impossible phone number',
        });
        return z.NEVER;
      }
      return parsed.format('E.164');
    } catch {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Invalid international phone number',
      });
      return z.NEVER;
    }
  });

/**
 * Validates password length by counting Unicode code points: [...password].length.
 * Preserves raw input: never trims or normalizes spaces or Unicode characters.
 */
export const passwordSchema = z
  .string({ required_error: 'Password is required' })
  .superRefine((val, ctx) => {
    if (typeof val !== 'string') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Password must be a string',
      });
      return false;
    }
    const codePointLength = [...val].length;
    if (codePointLength < 12 || codePointLength > 128) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Password must contain between 12 and 128 characters',
      });
      return false;
    }
    return true;
  });

/**
 * Schema for POST /api/v1/auth/signup
 */
export const signupSchema = z.object({
  name: z
    .string({ required_error: 'Name is required' })
    .transform((val) => val.trim())
    .refine((val) => val.length > 0, { message: 'Name cannot be empty' })
    .refine((val) => val.length <= 100, { message: 'Name cannot exceed 100 characters' }),
  number: phoneSchema,
  password: passwordSchema,
});

/**
 * Schema for POST /api/v1/auth/signin
 */
export const signinSchema = z.object({
  number: phoneSchema,
  password: passwordSchema,
});

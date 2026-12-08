import { z } from 'zod';

/** A versions field of a response, read leniently: a missing or malformed list is an empty one. */
export const versionList = z
  .unknown()
  .optional()
  .transform((value) => (Array.isArray(value) ? value.filter((item): item is number => Number.isInteger(item) && item > 0) : []));

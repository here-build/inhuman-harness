import { clsx, type ClassValue } from "clsx";

/** Merges conditional class values. */
export function cn(...inputs: ClassValue[]): string {
  return clsx(inputs);
}

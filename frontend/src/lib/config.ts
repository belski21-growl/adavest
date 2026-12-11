// Frontend configuration. The values below are the verified preprod
// deployment (see README section Deployment), so `npm run dev` works with no
// .env file at all. Copy .env.example to .env to override them.
//
// import.meta.env is undefined outside Vite (for example under tsx), so read
// it defensively instead of assuming it exists.

const env = (
  import.meta as unknown as { env?: Record<string, string | undefined> }
).env ?? {};

/** Cardano network this frontend talks to. Only preprod is deployed. */
export const NETWORK = (env.VITE_CARDANO_NETWORK ?? "preprod") as
  | "preprod"
  | "preview"
  | "mainnet";

/** Verified preprod vesting script address (public). */
export const DEFAULT_SCRIPT_ADDRESS =
  "addr_test1wq3dukum8kmu960hemu584wg5mnxwxf3zsege9nkya4ghvg0mmkaq";

/** Verified preprod script hash / policy ID (public). */
export const DEFAULT_POLICY_ID =
  "22de5b9b3db7c2e9f7cef943d5c8a6e667193114328c9676276a8bb1";

export const SCRIPT_ADDRESS =
  env.VITE_SCRIPT_ADDRESS ?? DEFAULT_SCRIPT_ADDRESS;

export const POLICY_ID = env.VITE_POLICY_ID ?? DEFAULT_POLICY_ID;

/**
 * Optional Blockfrost project ID. With it, the frontend lists every lock at
 * the script address through Blockfrost. Without it, protocol parameters
 * come from Ogmios and locks are the ones this browser created (the public
 * Koios REST API sends no CORS header, so browsers cannot read it directly).
 */
export const BLOCKFROST_PROJECT_ID = env.VITE_BLOCKFROST_PROJECT_ID ?? "";

/** Ogmios JSON-RPC endpoint (CORS-enabled on the Koios host). */
export const OGMIOS_URL =
  env.VITE_OGMIOS_URL ??
  `https://${NETWORK === "mainnet" ? "api" : NETWORK}.koios.rest/api/v1/ogmios`;

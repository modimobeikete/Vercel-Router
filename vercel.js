// Vercel evaluates this dynamic config while preparing the deployment.
//
// Regions:
// - Leave FUNCTION_REGIONS unset, empty, or set it to "auto" to use the
//   project's default region configured in Vercel.
// - Set FUNCTION_REGIONS to a region code, or a comma-separated list of codes
//   (for example "sin1" or "sin1,hkg1"), to deploy to specific regions.
//   Region codes: https://vercel.com/docs/regions#region-list.
//   Multi-region deployments are subject to the Vercel plan's limits.
const requestedRegions = (process.env.FUNCTION_REGIONS || "")
  .split(",")
  .map((region) => region.trim().toLowerCase())
  .filter((region) => region && region !== "auto");

export const config = {
  // Keep Vercel from auto-detecting the container entrypoint at the repo root.
  framework: null,
  functions: {
    "api/index.js": {
      maxDuration: 300,
    },
  },
  rewrites: [
    { source: "/(.*)", destination: "/api" },
  ],
  // With no override, omit regions so the Vercel project's default applies.
  ...(requestedRegions.length > 0
    ? { regions: [...new Set(requestedRegions)] }
    : {}),
};

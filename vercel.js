// Vercel evaluates this dynamic config while preparing the deployment.
//
// Regions:
// - Set FUNCTION_REGIONS to a region code, or a comma-separated list of codes
//   (for example "sin1" or "sin1,hkg1"), to deploy to specific regions.
// - Set FUNCTION_REGIONS to "auto" to omit regions and use the Vercel
//   project's default region instead.
// - Leave it unset to also use the Vercel project's default region.
//   Region codes: https://vercel.com/docs/regions#region-list.
//   Multi-region deployments are subject to the Vercel plan's limits.
const configuredRegions = (process.env.FUNCTION_REGIONS || "").trim();
const requestedRegions = configuredRegions
  .split(",")
  .map((region) => region.trim().toLowerCase())
  .filter((region) => region && region !== "auto");
const regions = [...new Set(requestedRegions)];

console.log(
  "[vercel] FUNCTION_REGIONS =",
  JSON.stringify(process.env.FUNCTION_REGIONS),
  regions.length > 0 ? `-> regions = ${regions.join(",")}` : "-> using project default",
);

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
  ...(regions.length > 0 ? { regions } : {}),
};

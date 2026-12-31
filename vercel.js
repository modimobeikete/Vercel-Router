// Vercel evaluates this dynamic config while preparing the deployment.
//
// Regions:
// - Without FUNCTION_REGIONS, default to hkg1 (Hong Kong), which is usually
//   the best Vercel region for visitors in mainland China.
// - Set FUNCTION_REGIONS to a region code, or a comma-separated list of codes
//   (for example "sin1" or "sin1,hkg1"), to deploy to specific regions.
// - Set FUNCTION_REGIONS to "auto" to omit regions and use the Vercel
//   project's default region instead.
//   Region codes: https://vercel.com/docs/regions#region-list.
//   Multi-region deployments are subject to the Vercel plan's limits.
const configuredRegions = (process.env.FUNCTION_REGIONS || "").trim();
const useProjectDefault = configuredRegions.toLowerCase() === "auto";
const requestedRegions = configuredRegions
  .split(",")
  .map((region) => region.trim().toLowerCase())
  .filter((region) => region && region !== "auto");
// Do not rely on the environment for the default: this file is evaluated
// before the build environment is available in some deployment paths.
const regions = useProjectDefault
  ? []
  : requestedRegions.length > 0
    ? [...new Set(requestedRegions)]
    : ["hkg1"];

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

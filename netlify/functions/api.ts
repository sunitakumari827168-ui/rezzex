import serverless from "serverless-http";
import { createApiApp } from "../../server-api.ts";

const app = createApiApp();
const expressHandler = serverless(app);

export const handler = async (
  event: Record<string, unknown>,
  context: Record<string, unknown>,
) => {
  const normalizedEvent = { ...event };
  if (
    typeof normalizedEvent.path === "string" &&
    normalizedEvent.path.startsWith("/.netlify/functions/api")
  ) {
    normalizedEvent.path =
      "/api" + normalizedEvent.path.slice("/.netlify/functions/api".length);
  }
  if (
    typeof normalizedEvent.rawPath === "string" &&
    normalizedEvent.rawPath.startsWith("/.netlify/functions/api")
  ) {
    normalizedEvent.rawPath =
      "/api" + normalizedEvent.rawPath.slice("/.netlify/functions/api".length);
  }
  return expressHandler(normalizedEvent, context);
};

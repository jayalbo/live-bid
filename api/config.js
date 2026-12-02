import { configResponse } from "../server/handlers.js";

export function GET() {
  const { status, body } = configResponse(process.env);
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

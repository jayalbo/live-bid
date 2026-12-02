import { tokenResponse } from "../server/handlers.js";

export async function POST(request) {
  const { status, body } = tokenResponse(process.env, await request.text());
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

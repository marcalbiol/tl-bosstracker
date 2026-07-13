import { getDeployStore, getStore } from "@netlify/blobs";
import { validateStateUpdate } from "../../state-schema.js";
import { isAuthorized } from "../auth-utils.mjs";

const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
});

const getStateStore = (context: any) => context.deploy?.context === "production"
  ? getStore("respawn-atlas-state", { consistency: "strong" })
  : getDeployStore("respawn-atlas-state", { consistency: "strong" });

export default async (request: Request, context: any) => {
  if (!isAuthorized(request, process.env.SESSION_SECRET || "")) return response({ error: "Unauthorized" }, 401);
  const store = getStateStore(context);

  if (request.method === "GET") {
    const { blobs } = await store.list({ prefix: "timer/" });
    const values = await Promise.all(blobs.map(async ({ key }) => [key.slice(6), await store.get(key, { type: "json" })]));
    return response(Object.fromEntries(values));
  }

  if (request.method === "PATCH") {
    try {
      const update = validateStateUpdate(await request.json());
      await store.setJSON(`timer/${update.id}`, update);
      return response(update);
    } catch (error) {
      return response({ error: error instanceof Error ? error.message : "Invalid data" }, 400);
    }
  }

  return response({ error: "Method not allowed" }, 405);
};

export const config = { path: "/api/state" };

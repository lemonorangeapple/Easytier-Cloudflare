// Pages Function: hand WebSocket upgrades, /health and /status to the relay
// Durable Object; serve the static site for everything else.
import { routeToRelay, type EntryEnv } from "../../src/entry.js";

export const onRequest: PagesFunction<EntryEnv> = async (context) =>
  (await routeToRelay(context.request, context.env)) ?? context.next();

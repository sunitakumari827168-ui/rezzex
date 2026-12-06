import type { IncomingMessage, ServerResponse } from "node:http";
import { createApiApp } from "../server-api.js";

const app = createApiApp();

export default function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Vercel's Node runtime may attach a getter-only `req.body`; remove it when
  // unconfigured for assignment so Express's json body parser can assign `req.body`.
  const bodyDesc = Object.getOwnPropertyDescriptor(req, "body");
  if (bodyDesc && !bodyDesc.set && bodyDesc.configurable) {
    delete (req as IncomingMessage & { body?: unknown }).body;
  }

  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    res.once("finish", done);
    res.once("close", done);

    app(
      req as Parameters<typeof app>[0],
      res as Parameters<typeof app>[1],
      done,
    );
  });
}

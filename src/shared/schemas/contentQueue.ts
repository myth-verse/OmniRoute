import { z } from "zod";

import { CONTENT_QUEUE_KINDS, CONTENT_QUEUE_STATUSES } from "@/lib/db/contentQueue";
import { parseAndValidatePublicUrl } from "@/shared/network/outboundUrlGuard";

function isPublicHttpUrl(value: string): boolean {
  try {
    parseAndValidatePublicUrl(value);
    return true;
  } catch {
    return false;
  }
}

export const ContentQueueEnqueueSchema = z
  .object({
    url: z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .refine(isPublicHttpUrl, "url must be a public http(s) URL without credentials"),
    kind: z.enum(CONTENT_QUEUE_KINDS).default("web"),
    priority: z.number().int().min(-100).max(100).default(0),
    focusHint: z.string().trim().max(500).optional(),
    maxAttempts: z.number().int().min(1).max(10).optional(),
  })
  .strict()
  .refine((body) => body.kind !== "video" || body.url.toLowerCase().startsWith("https://"), {
    message: "video sources must use https",
    path: ["url"],
  });

export const ContentQueueListQuerySchema = z.object({
  status: z.enum(CONTENT_QUEUE_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

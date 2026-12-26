import { expect, it } from "vitest";
import type { Express } from "express";
import { documentService } from "./services/documents";

const file = (buffer: Buffer, mimetype: string) => ({ buffer, mimetype }) as Express.Multer.File;

it("reports a broken picture as an error instead of shutting the server down", async () => {
  await expect(documentService.extractText(file(Buffer.from("not a picture"), "image/png"))).rejects.toThrow();
}, 60_000);

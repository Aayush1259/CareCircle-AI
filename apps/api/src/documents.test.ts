import { jsPDF } from "jspdf";
import { expect, it } from "vitest";
import type { Express } from "express";
import { documentService } from "./services/documents";

const file = (buffer: Buffer, mimetype: string) => ({ buffer, mimetype }) as Express.Multer.File;

it("reports a broken picture as an error instead of shutting the server down", async () => {
  await expect(documentService.extractText(file(Buffer.from("not a picture"), "image/png"))).rejects.toThrow();
}, 60_000);

it("reads a PDF in its own thread", async () => {
  const pdf = new jsPDF();
  pdf.text("Take one tablet in the morning", 10, 10);
  const text = await documentService.extractText(file(Buffer.from(pdf.output("arraybuffer")), "application/pdf"));
  expect(text).toContain("Take one tablet in the morning");
});

it("reports a broken PDF as an error", async () => {
  await expect(documentService.extractText(file(Buffer.from("%PDF-1.4 broken"), "application/pdf"))).rejects.toThrow("could not be read");
});

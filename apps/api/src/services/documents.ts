import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import Tesseract from "tesseract.js";
import type { Express } from "express";

const OCR_LIMIT_MS = 60_000;
const PDF_LIMIT_MS = 20_000;
const PDF_MEMORY_MB = 256;
const PDF_MAX_CHARS = 1_000_000;

/** Files are read one at a time, so a pile of uploads cannot use up the server's memory. */
let queue: Promise<unknown> = Promise.resolve();
const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
  const result = queue.then(work, work);
  queue = result.catch(() => undefined);
  return result;
};

/** Stops work that takes too long. `cancel` must end it for real, not only stop waiting. */
const withTimeLimit = async <T>(work: Promise<T>, ms: number, cancel: () => unknown): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          void cancel();
          reject(new Error("This file took too long to read."));
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

const readPicture = async (buffer: Buffer) => {
  // Without an errorHandler, one broken picture throws outside every try/catch and shuts the server down.
  const worker = await Tesseract.createWorker("eng", 1, { errorHandler: () => undefined });
  // The library does not listen for its own thread dying, which would also end the server.
  (worker as unknown as { worker: Worker }).worker.on("error", () => undefined);
  try {
    const result = await withTimeLimit(worker.recognize(buffer), OCR_LIMIT_MS, () => worker.terminate());
    return result.data.text;
  } catch (error) {
    throw error instanceof Error ? error : new Error("This picture could not be read.");
  } finally {
    await worker.terminate();
  }
};

/**
 * Reads a PDF in its own thread. A small file can hold a huge amount of text, and reading it in the
 * main thread makes every other visitor wait. The thread has its own memory limit, so a file made to
 * use up memory ends the thread and not the server.
 */
const PDF_THREAD = `
const { parentPort, workerData } = require("node:worker_threads");
require(workerData.reader)(workerData.file).then(
  (result) => parentPort.postMessage({ text: String(result.text || "").slice(0, workerData.maxChars) }),
  () => parentPort.postMessage({ failed: true }),
);`;
const pdfReader = createRequire(import.meta.url).resolve("pdf-parse/lib/pdf-parse.js");

const readPdf = async (buffer: Buffer) => {
  const thread = new Worker(PDF_THREAD, {
    eval: true,
    // A small Buffer shares memory with other data, which this reader gets wrong, so it gets its own copy.
    workerData: { reader: pdfReader, file: new Uint8Array(buffer), maxChars: PDF_MAX_CHARS },
    resourceLimits: { maxOldGenerationSizeMb: PDF_MEMORY_MB },
  });
  const work = new Promise<string>((resolve, reject) => {
    const failed = () => reject(new Error("This PDF could not be read."));
    thread.once("message", (reply: { text?: string; failed?: boolean }) => (reply.failed ? failed() : resolve(reply.text ?? "")));
    thread.once("error", failed);
    thread.once("exit", failed);
  });
  try {
    return await withTimeLimit(work, PDF_LIMIT_MS, () => thread.terminate());
  } finally {
    await thread.terminate();
  }
};

/** Reads the first bytes of a file, because its name and type are only what the sender claims. */
export const realFileType = (buffer: Buffer) => {
  if (buffer.subarray(0, 1024).includes("%PDF-")) return "application/pdf";
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (buffer.toString("latin1", 0, 4) === "RIFF" && buffer.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return null;
};

export const documentService = {
  async extractText(file?: Express.Multer.File) {
    if (!file) {
      return "No file was provided. Use demo fallback analysis.";
    }

    const mime = file.mimetype.toLowerCase();
    if (mime.includes("pdf")) {
      return (await oneAtATime(() => readPdf(file.buffer))) || "PDF uploaded but no text was extracted.";
    }

    if (mime.includes("png") || mime.includes("jpg") || mime.includes("jpeg")) {
      return (await oneAtATime(() => readPicture(file.buffer))) || "Image uploaded but OCR returned no readable text.";
    }

    return "Unsupported file type. Please upload a PDF or image.";
  },
};

import pdfParse from "pdf-parse";
import Tesseract from "tesseract.js";
import type { Express } from "express";

const OCR_LIMIT_MS = 60_000;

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
  try {
    const result = await withTimeLimit(worker.recognize(buffer), OCR_LIMIT_MS, () => worker.terminate());
    return result.data.text;
  } catch (error) {
    throw error instanceof Error ? error : new Error("This picture could not be read.");
  } finally {
    await worker.terminate();
  }
};

export const documentService = {
  async extractText(file?: Express.Multer.File) {
    if (!file) {
      return "No file was provided. Use demo fallback analysis.";
    }

    const mime = file.mimetype.toLowerCase();
    if (mime.includes("pdf")) {
      const parsed = await pdfParse(file.buffer);
      return parsed.text || "PDF uploaded but no text was extracted.";
    }

    if (mime.includes("png") || mime.includes("jpg") || mime.includes("jpeg")) {
      return (await oneAtATime(() => readPicture(file.buffer))) || "Image uploaded but OCR returned no readable text.";
    }

    return "Unsupported file type. Please upload a PDF or image.";
  },
};

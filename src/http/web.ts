import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';

export const STYLE = readFileSync(new URL('./style.css', import.meta.url));

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function readForm(req: IncomingMessage, maxChars = 4096): Promise<URLSearchParams> {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > maxChars) throw new HttpError(413, 'That request is too large.');
  }
  return new URLSearchParams(body);
}

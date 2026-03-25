/**
 * eBay Handler — intercepts WhatsApp images with "ebay" caption
 * and creates eBay listings via the Trading API.
 *
 * Trigger: caption starts with "ebay" (case-insensitive)
 *   "ebay 12,50" → Festpreis 12.50 EUR
 *   "ebay"       → Auktion ab 1 EUR (kein Startpreis)
 *
 * Flow: download image → VLM describes item → ebay_list.py creates listing
 *
 * Runs at orchestrator level — no container/SuKI needed.
 */

import { execFile } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

import type { WAMessage } from '@whiskeysockets/baileys';
import { downloadMediaMessage } from '@whiskeysockets/baileys';

import { logger } from './logger.js';

const execFileAsync = promisify(execFile);

// --- Config ---
const EBAY_TRIGGER = /^ebay\b/i;
const EBAY_SCRIPT = path.join(process.cwd(), 'scripts', 'ebay', 'ebay_list.py');
// Use the main LLM (Qwen3.5 is natively multimodal — no separate VLM needed)
const VLM_URL =
  process.env.ANTHROPIC_BASE_URL ||
  process.env.VLM_URL ||
  'http://localhost:8088';
const VLM_MODEL = process.env.VLM_MODEL || 'qwen35-35b';
const VLM_AUTH_TOKEN = process.env.ANTHROPIC_AUTH_TOKEN || '';
const VLM_TIMEOUT_MS = 60_000;

// --- Caption parsing ---

interface EbayCaption {
  price: number | null;
}

/**
 * Parse price from caption. Supports German (12,50) and English (12.50) decimals.
 * "ebay 12,50" → 12.50 | "ebay 12" → 12 | "ebay" → null
 */
function parseEbayCaption(caption: string): EbayCaption {
  const trimmed = caption.replace(/^ebay\s*/i, '').trim();
  if (!trimmed) return { price: null };

  // Match decimal: 12,50 or 12.50 or 12,5
  const decMatch = trimmed.match(/^(\d+)[.,](\d{1,2})$/);
  if (decMatch) {
    return { price: parseFloat(`${decMatch[1]}.${decMatch[2]}`) };
  }

  // Match integer: 12
  const intMatch = trimmed.match(/^(\d+)$/);
  if (intMatch) {
    return { price: parseInt(intMatch[1], 10) };
  }

  return { price: null };
}

// --- VLM image description ---

interface EbayDescription {
  title: string;
  description: string;
}

async function describeForEbay(
  imageBuffer: Buffer,
  mimeType: string,
): Promise<EbayDescription | null> {
  const mediaType = mimeType.includes('webp')
    ? 'image/webp'
    : mimeType.includes('png')
      ? 'image/png'
      : 'image/jpeg';
  const b64 = imageBuffer.toString('base64');
  const dataUrl = `data:${mediaType};base64,${b64}`;

  const prompt = [
    'Du siehst ein Foto eines Gegenstands, der auf eBay verkauft werden soll.',
    'Erstelle ein JSON-Objekt mit genau zwei Feldern:',
    '- "title": Prägnanter eBay-Titel auf Deutsch, max 70 Zeichen. Fokus auf Marke, Modell, wichtigste Eigenschaft.',
    '- "description": Beschreibung auf Deutsch, max 500 Zeichen. Sichtbare Merkmale, Zustand, Lieferumfang.',
    'Antworte NUR mit dem JSON-Objekt, kein anderer Text.',
  ].join('\n');

  const body = JSON.stringify({
    model: VLM_MODEL,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: dataUrl } },
          { type: 'text', text: prompt },
        ],
      },
    ],
    max_tokens: 1000,
    temperature: 0.1,
    stream: false,
    // Qwen3.5: disable thinking mode so output is concise (JSON lands in reasoning field either way)
    chat_template_kwargs: { enable_thinking: false },
  });

  return new Promise((resolve) => {
    const url = new URL('/v1/chat/completions', VLM_URL);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          ...(VLM_AUTH_TOKEN
            ? { Authorization: `Bearer ${VLM_AUTH_TOKEN}` }
            : {}),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk: string) => {
          data += chunk;
        });
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data) as {
              choices?: Array<{
                message?: {
                  content?: string | null;
                  reasoning?: string | null;
                };
              }>;
            };
            const msg = parsed.choices?.[0]?.message;
            // Qwen3.5 in thinking-mode puts output in reasoning, content is null
            const raw =
              msg?.content?.trim() || msg?.reasoning?.trim() || '';
            if (!raw) {
              logger.warn('VLM returned empty content and reasoning');
              resolve(null);
              return;
            }
            // Extract JSON from response (may be wrapped in ```json...``` or mixed with reasoning)
            const jsonMatch = raw.match(/\{[\s\S]*\}/);
            if (!jsonMatch) {
              // Fallback: VLM returned plain text instead of JSON — use it as both title and description
              logger.info('VLM returned plain text, using as description');
              const lines = raw.split('\n').filter((l: string) => l.trim());
              resolve({
                title: lines[0]?.substring(0, 70) || 'Artikel',
                description: raw.substring(0, 500),
              });
              return;
            }
            const result = JSON.parse(jsonMatch[0]) as {
              title?: string;
              description?: string;
            };
            if (!result.title) {
              resolve(null);
              return;
            }
            resolve({
              title: result.title,
              description: result.description || result.title,
            });
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on('error', () => resolve(null));
    req.setTimeout(VLM_TIMEOUT_MS, () => {
      req.destroy();
      resolve(null);
    });
    req.write(body);
    req.end();
  });
}

// --- Public API ---

/**
 * Check if a WhatsApp message is an eBay listing request (image with "ebay" caption).
 */
export function isEbayImage(msg: WAMessage): boolean {
  const caption = msg.message?.imageMessage?.caption;
  if (!caption) return false;
  return EBAY_TRIGGER.test(caption.trim());
}

/**
 * Process an eBay image: download, VLM describe, create listing via ebay_list.py.
 * Returns a confirmation message string, or throws on failure.
 */
export async function handleEbayImage(msg: WAMessage): Promise<string> {
  const caption = msg.message?.imageMessage?.caption || 'ebay';
  const mimetype = msg.message?.imageMessage?.mimetype || 'image/jpeg';
  const ext = mimetype.includes('png')
    ? 'png'
    : mimetype.includes('webp')
      ? 'webp'
      : 'jpg';

  logger.info({ caption, mimetype }, 'Processing eBay image');

  const { price } = parseEbayCaption(caption);

  // 1. Download image from WhatsApp
  const imageBuffer = (await downloadMediaMessage(
    msg,
    'buffer',
    {},
  )) as Buffer;
  logger.info({ size: imageBuffer.length }, 'eBay image downloaded');

  // 2. Save to temp file (ebay_list.py handles upload to eBay image hosting)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ebay-'));
  const imgPath = path.join(tmpDir, `item.${ext}`);
  fs.writeFileSync(imgPath, imageBuffer);

  try {
    // 3. VLM description
    const vlmResult = await describeForEbay(imageBuffer, mimetype);
    if (!vlmResult || !vlmResult.title) {
      throw new Error('VLM konnte das Bild nicht beschreiben');
    }

    const title = vlmResult.title.substring(0, 80);
    const description = vlmResult.description.substring(0, 4000);

    logger.info({ title, price }, 'eBay VLM description ready');

    // 4. Check for EBAY_AUTH_TOKEN
    const token = process.env.EBAY_AUTH_TOKEN;
    if (!token) {
      const priceStr = price
        ? `${price.toFixed(2).replace('.', ',')} EUR`
        : 'Auktion ohne Startpreis';
      return [
        'eBay-Entwurf vorbereitet (Token fehlt noch):',
        `Titel: ${title}`,
        `Preis: ${priceStr}`,
        `Beschreibung: ${description.substring(0, 150)}...`,
        '',
        'Sobald dein eBay Developer Account aktiv ist, wird das automatisch eingestellt.',
      ].join('\n');
    }

    // 5. Call ebay_list.py
    const listingPrice = price ?? 1.0;
    const args = [
      EBAY_SCRIPT,
      'list',
      '--title',
      title,
      '--description',
      description,
      '--price',
      listingPrice.toString(),
      '--condition',
      'USED_GOOD',
      '--image',
      imgPath,
      '--marketplace',
      'DE',
      '--currency',
      'EUR',
      '--draft',
    ];

    if (!price) {
      args.push('--format', 'AUCTION');
    }

    const { stdout, stderr } = await execFileAsync('python3', args, {
      timeout: 60_000,
      env: { ...process.env, EBAY_AUTH_TOKEN: token },
    });

    if (stderr) {
      logger.warn({ stderr: stderr.slice(0, 300) }, 'eBay script stderr');
    }

    logger.info(
      { stdout: stdout.slice(0, 200) },
      'eBay listing created',
    );

    const priceStr = price
      ? `${price.toFixed(2).replace('.', ',')} EUR Festpreis`
      : 'Auktion ab 1,00 EUR';

    return [
      `eBay-Entwurf erstellt:`,
      `Titel: ${title}`,
      `Preis: ${priceStr}`,
      '',
      stdout.trim(),
    ].join('\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

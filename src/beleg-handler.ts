/**
 * Beleg Handler — intercepts WhatsApp images with receipt-related captions
 * and uploads them as PDFs to OneDrive.
 *
 * Trigger captions (case-insensitive): "Beleg", "Rechnung", "Steuer"
 * Target: OneDrive /02. PommerITConsultingGmbH/03. Dokumente/Belege/YYYY_MM/
 *
 * Runs at orchestrator level — no container/SuKI needed.
 */

import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

import type { WAMessage } from '@whiskeysockets/baileys';
import { downloadMediaMessage } from '@whiskeysockets/baileys';

import { logger } from './logger.js';

const execFileAsync = promisify(execFile);

// --- Config ---
const TENANT_ID = '7cc2556b-c7a7-4e9c-abd8-8e140c9bd3b7';
const CLIENT_ID = '15113b55-5aa3-4da0-ac34-a59a2b670dab';
const TOKEN_CACHE_PATH = path.join(
  os.homedir(),
  '.ms-mcp',
  'token-cache-klaus.json',
);
const ONEDRIVE_BASE_PATH = '/02. PommerITConsultingGmbH/03. Dokumente/Belege';
const BELEG_TRIGGERS = /\b(beleg|rechnung|steuer)\b/i;

// --- Token management ---
let cachedToken: { accessToken: string; expiresAt: number } | null = null;

function readTokenFromCache(): {
  accessToken: string;
  expiresOn: number;
} | null {
  try {
    const cache = JSON.parse(fs.readFileSync(TOKEN_CACHE_PATH, 'utf-8'));
    const tokens = cache.AccessToken;
    if (!tokens) return null;
    for (const key of Object.keys(tokens)) {
      const entry = tokens[key];
      if (entry.secret && entry.expires_on) {
        const target = entry.target || '';
        if (target.includes('Files.ReadWrite')) {
          return {
            accessToken: entry.secret,
            expiresOn: Number(entry.expires_on),
          };
        }
      }
    }
    // Fallback: use any token
    for (const key of Object.keys(tokens)) {
      const entry = tokens[key];
      if (entry.secret && entry.expires_on) {
        return {
          accessToken: entry.secret,
          expiresOn: Number(entry.expires_on),
        };
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function readRefreshToken(): string | null {
  try {
    const cache = JSON.parse(fs.readFileSync(TOKEN_CACHE_PATH, 'utf-8'));
    const tokens = cache.RefreshToken;
    if (!tokens) return null;
    for (const key of Object.keys(tokens)) {
      if (tokens[key].secret) return tokens[key].secret;
    }
  } catch {
    // ignore
  }
  return null;
}

async function getAccessToken(): Promise<string> {
  // Check in-memory cache
  if (cachedToken && Date.now() / 1000 < cachedToken.expiresAt - 120) {
    return cachedToken.accessToken;
  }

  // Try reading from MSAL cache file (ms-mcp keeps it fresh)
  const cached = readTokenFromCache();
  if (cached && Date.now() / 1000 < cached.expiresOn - 120) {
    cachedToken = {
      accessToken: cached.accessToken,
      expiresAt: cached.expiresOn,
    };
    return cached.accessToken;
  }

  // Refresh via OAuth2 token endpoint
  const refreshToken = readRefreshToken();
  if (!refreshToken) {
    throw new Error(
      'No refresh token available — run pnpm auth login in ms-mcp',
    );
  }

  const res = await fetch(
    `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        scope: 'Files.ReadWrite offline_access',
      }),
    },
  );

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Token refresh failed: ${err.substring(0, 200)}`);
  }

  const data = (await res.json()) as {
    access_token: string;
    expires_in: number;
  };
  cachedToken = {
    accessToken: data.access_token,
    expiresAt: Date.now() / 1000 + data.expires_in,
  };
  return data.access_token;
}

// --- Image to PDF conversion ---
const IMG_TO_PDF_SCRIPT = `
import sys, fitz
img_path, pdf_path = sys.argv[1], sys.argv[2]
img_data = open(img_path, 'rb').read()
doc = fitz.open()
img_doc = fitz.open(stream=img_data, filetype=img_path.rsplit('.',1)[-1])
rect = img_doc[0].rect
page = doc.new_page(width=rect.width, height=rect.height)
page.insert_image(rect, stream=img_data)
doc.save(pdf_path)
`.trim();

async function imageToPdf(imageBuffer: Buffer, ext: string): Promise<Buffer> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beleg-'));
  const imgPath = path.join(tmpDir, `image.${ext}`);
  const pdfPath = path.join(tmpDir, 'output.pdf');

  try {
    fs.writeFileSync(imgPath, imageBuffer);
    await execFileAsync(
      'python3',
      ['-c', IMG_TO_PDF_SCRIPT, imgPath, pdfPath],
      {
        timeout: 15_000,
      },
    );
    return fs.readFileSync(pdfPath);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// --- OneDrive upload ---
async function uploadToOneDrive(
  pdfBuffer: Buffer,
  fileName: string,
): Promise<string> {
  const token = await getAccessToken();
  const now = new Date();
  const folderName = `${now.getFullYear()}_${String(now.getMonth() + 1).padStart(2, '0')}`;
  const uploadPath = `${ONEDRIVE_BASE_PATH}/${folderName}/${fileName}`;

  const res = await fetch(
    `https://graph.microsoft.com/v1.0/me/drive/root:${encodeURI(uploadPath)}:/content`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/pdf',
      },
      body: pdfBuffer,
    },
  );

  if (!res.ok) {
    const err = await res.text();
    throw new Error(
      `OneDrive upload failed (${res.status}): ${err.substring(0, 200)}`,
    );
  }

  const data = (await res.json()) as { webUrl?: string };
  return data.webUrl || `OneDrive/Belege/${folderName}/${fileName}`;
}

// --- Email draft collection ---
const DRAFT_SUBJECT_PREFIX = 'Belegsammlung';
const DRAFT_RECIPIENT = 'klaus.pommer@pommerconsulting.de';

const MONTH_NAMES = [
  'Januar',
  'Februar',
  'März',
  'April',
  'Mai',
  'Juni',
  'Juli',
  'August',
  'September',
  'Oktober',
  'November',
  'Dezember',
];

/** Find existing monthly Beleg draft or create a new one. Returns the draft message ID. */
async function getOrCreateMonthlyDraft(now: Date): Promise<string> {
  const token = await getAccessToken();
  const h = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  const monthName = MONTH_NAMES[now.getMonth()];
  const year = now.getFullYear();
  const draftSubject = `${DRAFT_SUBJECT_PREFIX} ${monthName} ${year}`;

  // Search for existing draft in Drafts folder
  const filter = encodeURIComponent(`subject eq '${draftSubject}' and isDraft eq true`);
  const searchRes = await fetch(
    `https://graph.microsoft.com/v1.0/me/mailFolders/Drafts/messages?$filter=${filter}&$select=id,subject&$top=1`,
    { headers: h },
  );

  if (searchRes.ok) {
    const searchData = (await searchRes.json()) as { value?: Array<{ id: string }> };
    if (searchData.value && searchData.value.length > 0) {
      logger.info({ draftId: searchData.value[0].id.substring(0, 30) }, 'Found existing Beleg draft');
      return searchData.value[0].id;
    }
  }

  // Create new draft
  const createRes = await fetch('https://graph.microsoft.com/v1.0/me/messages', {
    method: 'POST',
    headers: h,
    body: JSON.stringify({
      subject: draftSubject,
      body: {
        contentType: 'Text',
        content: `Gesammelte Belege für ${monthName} ${year}.\n\nDiese Email wird automatisch mit neuen Belegen ergänzt, sobald du ein Foto mit Caption "Beleg" per WhatsApp schickst.`,
      },
      toRecipients: [{ emailAddress: { address: DRAFT_RECIPIENT } }],
    }),
  });

  if (!createRes.ok) {
    const err = await createRes.text();
    throw new Error(`Draft creation failed: ${err.substring(0, 200)}`);
  }

  const draft = (await createRes.json()) as { id: string };
  logger.info({ draftId: draft.id.substring(0, 30) }, 'Created new Beleg draft');
  return draft.id;
}

/** Attach a PDF to the monthly draft. */
async function attachToDraft(
  draftId: string,
  pdfBuffer: Buffer,
  fileName: string,
): Promise<void> {
  const token = await getAccessToken();
  const res = await fetch(
    `https://graph.microsoft.com/v1.0/me/messages/${encodeURIComponent(draftId)}/attachments`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: fileName,
        contentBytes: pdfBuffer.toString('base64'),
        contentType: 'application/pdf',
      }),
    },
  );

  if (!res.ok) {
    const err = await res.text();
    throw new Error(`Draft attachment failed: ${err.substring(0, 200)}`);
  }
}

// --- Public API ---

/**
 * Check if a WhatsApp message is a Beleg image (image with matching caption).
 */
export function isBelegImage(msg: WAMessage): boolean {
  const caption = msg.message?.imageMessage?.caption;
  if (!caption) return false;
  return BELEG_TRIGGERS.test(caption);
}

/**
 * Process a Beleg image: download, convert to PDF, upload to OneDrive.
 * Returns a confirmation message string, or throws on failure.
 */
export async function handleBelegImage(msg: WAMessage): Promise<string> {
  const caption = msg.message?.imageMessage?.caption || 'Beleg';
  const mimetype = msg.message?.imageMessage?.mimetype || 'image/jpeg';
  const ext = mimetype.includes('png')
    ? 'png'
    : mimetype.includes('webp')
      ? 'webp'
      : 'jpg';

  logger.info({ caption, mimetype }, 'Processing Beleg image');

  // 1. Download image from WhatsApp
  const imageBuffer = (await downloadMediaMessage(msg, 'buffer', {})) as Buffer;
  logger.info({ size: imageBuffer.length }, 'Beleg image downloaded');

  // 2. Convert to PDF
  const pdfBuffer = await imageToPdf(imageBuffer, ext);
  logger.info({ size: pdfBuffer.length }, 'Beleg converted to PDF');

  // 3. Generate filename
  const now = new Date();
  const ts = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    '_',
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0'),
  ].join('');
  const safeCaption = caption
    .replace(/[^a-zA-Z0-9äöüÄÖÜß_-]/g, '_')
    .substring(0, 30)
    .replace(/_+$/, '');
  const fileName = `${safeCaption}_${ts}.pdf`;

  // 4. Upload to OneDrive
  await uploadToOneDrive(pdfBuffer, fileName);
  const folderName = `${now.getFullYear()}_${String(now.getMonth() + 1).padStart(2, '0')}`;
  logger.info({ fileName, folderName }, 'Beleg uploaded to OneDrive');

  // 5. Attach to monthly email draft
  try {
    const draftId = await getOrCreateMonthlyDraft(now);
    await attachToDraft(draftId, pdfBuffer, fileName);
    logger.info({ fileName, draftId: draftId.substring(0, 30) }, 'Beleg attached to draft');
  } catch (err) {
    // Draft failure is non-fatal — OneDrive upload already succeeded
    logger.error({ err, fileName }, 'Failed to attach Beleg to draft (OneDrive OK)');
  }

  return `Beleg gespeichert: ${fileName} → Belege/${folderName}/ + Email-Draft`;
}
